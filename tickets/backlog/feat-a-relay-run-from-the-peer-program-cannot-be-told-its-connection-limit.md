description: A node can now be told how many machines may connect to it, but the peer program this repository ships — the normal way to run a relay here — never passes that setting and offers no way to give it, so a relay started that way still accepts 16 machines and refuses the 17th.
files: packages/reference-peer/src/cli.ts, packages/reference-peer/README.md, packages/db-p2p/src/libp2p-node-base.ts, packages/db-p2p/src/connection-monitor.ts
difficulty: easy
tradeoffs: A maintainer may hold that the peer program is a reference and development harness, not a deployment — a real relay operator embeds the library and can already pass the setting — and that adding operator knobs to the program invites more of them.

# A relay run from the peer program cannot be told its connection limit

## Background

GitHub [#73](https://github.com/gotchoices/Optimystic/issues/73) made a node's connection limits settable: a host building a node passes `connectionManager: { maxConnections, inboundConnectionThreshold, maxIncomingPendingConnections }` and the node uses them, defaulting `maxConnections` to 16 (ticket `a-node-s-connection-limits-are-configurable`, commit `ticket(implement): a-node-s-connection-limits-are-configurable`). That reaches every host that writes its own program.

## The gap

The peer program in this repository is the only way to run a node here without writing a program, and it is the only thing here that runs a relay: `packages/reference-peer/src/cli.ts` builds its node with `relay: effectiveRelay`, which is on by default for any peer with an inbound listen address. That same call passes no `connectionManager` at all, and none of the program's roughly twenty command-line options concerns connection limits. So a relay started from it holds 16 connections and refuses the 17th machine, with nothing the operator can type to change it — the same wall #73 reported, measured there as 534 refused connections in about three minutes and joins stretching to 133–214 s with 20 peers behind one relay.

A relay is exactly the node the library's own documentation says must raise the limit, so the one node shape that most needs the setting is the one shape this repository cannot give it to.

## What is wanted

An operator running the peer program as a relay can say how many machines may reach it, and the program tells the node. Two questions sit inside that and are the reason this is not simply "add a flag":

- **Whether a relay should have to be told at all.** `relay` being on is itself a statement that other machines reach this node. A relay may deserve a higher default than a leaf machine's 16 rather than silence, in which case the number needs a basis — the circuit-relay reservation limit the program already sets is one input, and #73's working figure was 256.
- **Which of the three limits the program exposes.** `maxConnections` is the one with measured impact. The two admission limits (`inboundConnectionThreshold`, `maxIncomingPendingConnections`) matter when many machines behind one address reconnect together, which is a plausible shape for a test mesh but has not been reported here.

Whatever is exposed belongs in `packages/reference-peer/README.md` beside the other flags, and should say who needs to raise it.

## Related, but not this

- `debt-reference-peer-cli-flags-untestable` — nothing checks that a declared flag actually reaches the node. That check would not have caught this: there is no flag to drop.
- `feat-no-deployment-validates-transactions-at-pend` — the same shape at the same call site: a library capability the program passes nothing for. If both are taken up together, they are one pass over that call.
