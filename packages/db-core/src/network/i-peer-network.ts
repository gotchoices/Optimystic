import type { AbortOptions, PeerId, Stream } from "./types.js";

export type IPeerNetwork = {
  /**
   * This node's own peer id, so a protocol client never dials or follows a redirect to itself.
   * Implementations without an identity omit it.
   */
  readonly localPeerId?: PeerId;

  /**
   * Dial a peer and establish a protocol stream
   */
  connect(peerId: PeerId, protocol: string, options?: AbortOptions): Promise<Stream>;

  /**
   * Optionally teach the dialer how to reach `peerId`, from addresses carried by an
   * application-level message (a cluster record's peer map, a redirect payload).
   *
   * This exists because libp2p only propagates a peer's addresses to peers it is
   * DIRECTLY connected to. A cohort here is chosen by key position, so a member
   * routinely shares a cohort with a relay-only peer it has never met and holds an
   * empty address list for it — a dial by peer id alone then fails immediately. Our
   * own protocol messages already carry the addresses; this is the seam that lets a
   * recipient keep them.
   *
   * Addresses are multiaddr strings (matching `ClusterPeers` / `RedirectPayload`), so
   * db-core needs no multiaddr dependency. The peer's identity crosses as text for a
   * related reason: both arrive as text in the message this seam exists to drain, and
   * the implementation decodes the id once, at the one boundary that needs the decoded
   * form (libp2p's peer store). An offer the implementation declines — because it has
   * already written that exact address set for that peer — then costs no decode at all.
   *
   * Note the deliberate asymmetry with `connect(peerId: PeerId, …)` above: a caller
   * there is about to dial, so it holds a decoded id already and passing text would mean
   * decoding it again. Implementations without an address book omit this method.
   */
  recordPeerAddresses?(peerIdStr: string, multiaddrs: string[]): void;
}
