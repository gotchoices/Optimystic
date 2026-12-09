import type { ConnectionManagerInit } from 'libp2p';

// Re-exported so an app can build a `NodeOptions.connectionMonitor` without depending on `libp2p`
// itself at the major this package is built against.
export type { ConnectionMonitorInit as Libp2pConnectionMonitorInit } from 'libp2p';

/**
 * The connection-manager deadlines and admission limits `NodeOptions.connectionManager` passes
 * through to libp2p: three timeouts, and three counts that decide which inbound connections the
 * node accepts at all.
 */
export type Libp2pConnectionLimits = Pick<
	ConnectionManagerInit,
	'dialTimeout' | 'inboundUpgradeTimeout' | 'addressDialTimeout'
	| 'maxConnections' | 'inboundConnectionThreshold' | 'maxIncomingPendingConnections'
>;

/**
 * Connections a node keeps before libp2p starts refusing inbound ones, when
 * `NodeOptions.connectionManager.maxConnections` is unset. Far under libp2p's own default (300 on
 * Node, 100 in a browser build), because the common node here is a leaf machine — often a phone —
 * that talks to its cohort and a relay and nothing else, and every connection it holds costs it
 * memory and keep-alive traffic.
 *
 * A node many machines reach at once — a relay, a bootstrap node, a cluster coordinator — must
 * raise it: past this count libp2p refuses the inbound connection outright
 * (`connection from … refused - maxConnections exceeded`), so a relay left at this default stalls
 * the 17th peer that tries to reach the network through it.
 */
export const DEFAULT_MAX_CONNECTIONS = 16;

/** The {@link Libp2pConnectionLimits} fields that are counts rather than deadlines. */
export type ConnectionCountField = 'maxConnections' | 'inboundConnectionThreshold' | 'maxIncomingPendingConnections';

/**
 * libp2p checks `maxConnections` itself and refuses anything below 1, but its check is a `<`
 * comparison, which `NaN` passes — and a `NaN` limit then fails every "do we have room?"
 * comparison too, so the node silently refuses every inbound connection for its whole life. A host
 * assembling these from configuration reaches `NaN` through `Number(…)` of anything that is not a
 * number, so each count is checked here instead of relying on libp2p's. The same argument covers
 * the two admission counts, which libp2p does not check at all: `maxIncomingPendingConnections` at
 * 0 refuses every inbound connection (its check is an equality against the pending count, which
 * starts at 0), and `inboundConnectionThreshold` — a per-second rate, libp2p's rate limiter spending
 * one point per inbound connection — refuses every one below 1.
 */
export function assertConnectionCount(field: ConnectionCountField, declared: number | undefined): void {
	if (declared === undefined) {
		return;
	}
	if (!Number.isInteger(declared) || declared < 1) {
		throw new RangeError(`connectionManager.${field} must be a whole number at or above 1, got ${declared}`);
	}
}
