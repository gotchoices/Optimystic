// What it costs several machines to insert unrelated rows into one table at the same time, at the plugin
// layer: an in-process mock mesh (memory storage) with a link delay between its nodes, one `Database` per
// node, each machine reading its own replica as a real one does. Run by hand after `yarn build`, never by
// `yarn test`. It exits non-zero, naming the cell, when a check on itself fails.
//
//   node test/concurrent-insert-cost.bench.mjs                              2 and 4 machines, one repeat: 1 to 2 minutes
//   FULL=1 MACHINES=8 INDEXES=0 node test/concurrent-insert-cost.bench.mjs  one slice of the whole grid
//
// Arms, for a group of M machines (every machine in every cohort, thresholds at production defaults):
//   solo    one machine writes: what agreement costs a group this size
//   shared  every machine writes to one table: what users get today
//   own     every machine writes to a table of its own: the same load with nothing to contend for
// `shared - own` is the cost of contention; `own - solo` is mostly one laptop running M nodes.
//
// Switches, lists comma-separated: MACHINES, ARM, LINK_MS (one way), INDEXES (0 or 1), PACE_MS (mean gap a
// writer leaves before each insert, exponential; 0 = back to back), ROWS (per writer), REPS (fresh meshes),
// JOBS (delayed cells run at once, 3). FULL=1 widens the defaults to the whole grid, three repeats, six rows.
//
// Left out, so the times are a lower bound for real machines: opening a stream, a further round trip for a
// request when none was prepared (packages/db-p2p/test/stream-open-costs-a-round-trip.spec.ts), and bandwidth
// and encoding, since records cross the mesh as objects. A writer that finishes early leaves the others less
// contention for their last rows; nothing corrects for that.
//
// Results, 2026-12-24, at commit 18e7331c plus this bench: Node 24.2.0, Windows 10, Xeon E3-1505M v6 (8 threads)
// that was also running other work. Three repeats, six rows per writer (four at the 30 s pace), the median over
// all acknowledged rows. What the figures mean is in docs/crdt-sync.md, Migration Path.
//
// The one-index figures were measured again later that day, at commit c3c3534c plus the change that has a commit
// of several collections refresh them before its first attempt. They come from another session, so compare them
// with the bare ones only roughly.
//
// 150 ms one way. Seconds per insert, median / worst; attempts per acknowledged insert; inserts that failed,
// each after 28 to 55 s of retries; seconds until every machine could read every row, own then shared.
//
//   pace, table      machines  solo         own          shared        attempts  failed     all readable
//   0, bare              2     1.01 / 1.08  0.96 / 0.98  2.04 / 2.22     1.92    0 of 36      5.8,  12.5
//                        4     1.98 / 2.01  2.00 / 2.30  2.06 / 30.8     2.79    4 of 72     12.0,  51.6
//                        8     2.02 / 2.08  2.34 / 3.18  3.39 / 35.9     5.59    27 of 144   14.3, 105.1
//   0, one index         2     1.04 / 1.12  1.05 / 1.14  2.15 / 6.63     1.72    0 of 36      6.3,  13.5
//                        4     2.10 / 2.26  2.07 / 2.21  2.04 / 28.9     2.22    3 of 72     12.5,  49.1
//                        8     2.26 / 2.50  3.37 / 4.33  3.82 / 53.0     5.11    24 of 144   21.0, 136.6
//   5 s, bare            2     0.95 / 0.99  0.98 / 1.28  0.96 / 1.99     1.17    0 of 36
//                        4     1.96 / 2.02  1.95 / 2.38  3.32 / 20.6     2.03    0 of 72
//                        8     2.17 / 2.28  2.15 / 2.56  5.19 / 35.6     4.34    11 of 144
//   5 s, one index       2                               1.00 / 2.13     1.14    0 of 36
//                        4                               3.35 / 25.4     2.39    1 of 72
//   30 s, bare           2                               0.98 / 1.07     1.00    0 of 24
//                        4                               2.01 / 5.56     1.21    0 of 48
//                        8                               2.18 / 21.8     1.58    0 of 96
//
// The shared medians of the three repeats lay within 0.2 s of each other, except at 4 machines and 5 s (2.6 to
// 3.4 bare, 2.1 to 3.4 indexed), 2 machines back to back indexed (1.2 to 2.2), and 8 machines back to back (2.7 to
// 6.1 bare, 3.4 to 4.6 indexed) and at 5 s (3.8 to 5.7). A back-to-back median is mostly the winner's: one writer
// streams its rows while the others back off, so read the worst beside it.
//
// Every solo insert was 3 round trips one after another with two machines and 6 with four or eight. Requests to
// other machines per insert, bare and back to back, solo then shared: 3.0 and 8.7; 18.5 and 63.4; 43.2 and 316.8.
//
// No delay, back to back, no insert failed. Seconds, median, with the worst for shared. The processor is the whole
// cost here: 8 machines' `own` is eight commits sharing one thread, and says little about eight machines.
// The bare solo cells were measured with two slices of the grid, so they are given as a range. The processor was
// slower in the one-index session, not the commit: a solo insert with four machines, measured again straight after
// with that refresh and with it switched off, took 0.08 s either way.
//
//   machines   bare: solo, own, shared                  one index: solo, own, shared
//      2       0.022 to 0.028, 0.091, 0.036 / 0.33      0.039, 0.078, 0.043 / 0.39
//      4       0.045 to 0.073, 0.276, 0.091 / 2.63      0.110, 0.381, 0.104 / 2.51
//      8       0.115 to 0.314, 0.767, 0.109 / 5.82      0.243, 1.66,  0.237 / 13.7
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

// Loaded only in the process that runs a cell: they take seconds to load, and the parent has no use for them.
const { Database } = process.env.CELL ? await import('@quereus/quereus') : {};
const { createMesh, buildNetworkTransactors } = process.env.CELL ? await import('@optimystic/db-p2p/testing') : {};
const { default: register } = process.env.CELL ? await import('../dist/plugin.js') : {};

/** How long after the last write every acknowledged row has to be readable on every machine. */
const READABLE_WITHIN_MS = 60_000;
/** How often a machine still missing rows reads again. */
const READ_AGAIN_MS = 50;
/** When the parent gives a cell up as hung. */
const CELL_LIMIT_MS = 400_000;
/** Zero-delay cells whose processes load side by side before they are measured one at a time. */
const LOADED_AT_ONCE = 6;
/** Round trips one after another in an uncontended insert, by group size: the documented consensus rounds
 * (packages/db-p2p/docs/cluster.md, Latency Considerations). */
const EXPECTED_ROUND_TRIPS = { 2: 3, 4: 6, 8: 6 };
const KINDS = ['cluster', 'repo', 'consult', 'archive', 'lineage'];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sum = values => values.reduce((total, value) => total + value, 0);
const mean = values => sum(values) / values.length;
function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// ---- One cell, in a child process ----

/** `transactor`, counting the pends it sends. A batched pend that answers `undefined` is not an attempt: the
 * caller falls back to one pend per collection, which inflates the count, so those are counted apart. */
function countingPends(transactor) {
	const counts = { pends: 0, fallbacks: 0 };
	const pend = transactor.pend.bind(transactor);
	transactor.pend = request => {
		counts.pends++;
		return pend(request);
	};
	const pendMany = transactor.pendMany.bind(transactor);
	transactor.pendMany = async requests => {
		// Counted as sent, so one that throws or is cut short still is.
		counts.pends++;
		const answer = await pendMany(requests);
		if (answer === undefined) {
			counts.pends--;
			counts.fallbacks++;
		}
		return answer;
	};
	return { transactor, counts };
}

/** A `Database` over one mesh node's transactor, as `mesh-node-harness.ts` builds one. */
function openMachine(transactor) {
	const db = new Database();
	const plugin = register(db, { default_transactor: 'shared', default_key_network: 'test', enable_cache: false });
	const counted = countingPends(transactor);
	plugin.collectionFactory.registerTransactor('shared:test', counted.transactor);
	for (const vtable of plugin.vtables) db.registerModule(vtable.name, vtable.module, vtable.auxData);
	for (const func of plugin.functions) db.registerFunction(func.schema);
	return { db, counts: counted.counts };
}

async function idsIn(db, table) {
	const ids = [];
	for await (const row of db.eval(`select Id from ${table}`)) ids.push(row.Id);
	return ids;
}

/** Every machine declares every table and index, each table gets one row, every machine reads every table. */
async function declareTables(machines, tables, indexes) {
	for (const { db } of machines) {
		for (const table of tables) {
			await db.exec(`create table ${table} (Id text primary key, Author text not null, Body text not null) using optimystic('tree://bench/${table}')`);
			if (indexes > 0) await db.exec(`create index ${table}_Author on ${table} (Author)`);
		}
	}
	for (const table of tables) await insertRow(machines[0].db, table, 'seed', 'seed');
	for (const { db } of machines) {
		for (const table of tables) await idsIn(db, table);
	}
}

function insertRow(db, table, id, author) {
	return db.exec(`insert into ${table} (Id, Author, Body) values (?, ?, ?)`, [id, author, `A message of ordinary length, written by ${author} as ${id}.`]);
}

/** The innermost error in `error`'s cause chain, by name and first line. */
function innermost(error) {
	let cause = error;
	while (cause.cause instanceof Error) cause = cause.cause;
	return `${cause.name}: ${String(cause.message).split('\n')[0]}`;
}

/** One writer's inserts, in order. One that fails is recorded and not retried, or the failure would vanish. */
async function writeRows(db, table, writer, rows, paceMs) {
	const inserts = [];
	for (let row = 0; row < rows; row++) {
		if (paceMs > 0) await sleep(-paceMs * Math.log(1 - Math.random()));
		const id = `w${writer}-${row}`;
		const startedAt = performance.now();
		let error;
		try {
			await insertRow(db, table, id, `writer-${writer}`);
		} catch (thrown) {
			error = innermost(thrown);
		}
		inserts.push({ table, id, startedAt, endedAt: performance.now(), ...(error === undefined ? {} : { error }) });
	}
	return inserts;
}

/** Read `table` on `db` until it shows every id in `wanted`: the ids still missing at `deadline`, and those seen. */
async function readUntil(db, table, wanted, deadline) {
	for (;;) {
		const seen = new Set(await idsIn(db, table));
		const missing = wanted.filter(id => !seen.has(id));
		if (missing.length === 0 || performance.now() > deadline) return { seen, missing };
		await sleep(READ_AGAIN_MS);
	}
}

/** The most of `requests` that ran one after another, never two at once: greedy by end time. */
function sequentialRequests(requests) {
	let count = 0;
	let free = -Infinity;
	for (const { startedAt, endedAt } of [...requests].sort((a, b) => a.endedAt - b.endedAt)) {
		if (startedAt < free) continue;
		count++;
		free = endedAt;
	}
	return count;
}

async function runCell({ machines: size, arm, linkOneWayMs, indexes, paceMs, rows }) {
	const mesh = await createMesh(size, { responsibilityK: size, clusterSize: size });
	// Production's undeclared transaction budget; the harness default could fail writes production would not.
	const transactors = buildNetworkTransactors(mesh, { selfFirstReads: true, timeoutMs: 30_000 });
	const machines = mesh.nodes.map(node => openMachine(transactors.get(node.peerId.toString())));
	const writers = machines.slice(0, arm === 'solo' ? 1 : size);
	const tableOf = writer => arm === 'own' ? `T${writer}` : 'T0';
	const tables = [...new Set(writers.map((_, writer) => tableOf(writer)))];
	await declareTables(machines, tables, indexes);

	const requests = [];
	mesh.failures.linkOneWayMs = linkOneWayMs;
	mesh.failures.onNodeRequest = request => { requests.push(request); };
	for (const { counts } of machines) Object.assign(counts, { pends: 0, fallbacks: 0 });
	const loopDelay = monitorEventLoopDelay({ resolution: 10 });
	loopDelay.enable();
	const utilization = performance.eventLoopUtilization();
	const inserts = (await Promise.all(writers.map(({ db }, writer) => writeRows(db, tableOf(writer), writer, rows, paceMs)))).flat();
	loopDelay.disable();
	const { utilization: busy } = performance.eventLoopUtilization(utilization);
	const written = performance.now();
	const pends = sum(writers.map(({ counts }) => counts.pends));
	const fallbacks = sum(writers.map(({ counts }) => counts.fallbacks));

	const acked = inserts.filter(insert => insert.error === undefined);
	const failed = inserts.filter(insert => insert.error !== undefined);
	const ackedIn = table => acked.filter(insert => insert.table === table).map(insert => insert.id);
	const reads = await Promise.all(machines.map(async ({ db }) => {
		const byTable = new Map();
		for (const table of tables) byTable.set(table, await readUntil(db, table, ackedIn(table), written + READABLE_WITHIN_MS));
		return byTable;
	}));
	const readable = performance.now();
	// Requests still riding when the last writer finished belong to the writes that sent them.
	await sleep(3 * linkOneWayMs);

	const writePhase = requests.filter(request => request.startedAt <= written);
	const requestMs = writePhase.map(request => request.endedAt - request.startedAt);
	return {
		ackedMs: acked.map(insert => insert.endedAt - insert.startedAt),
		failedMs: failed.map(insert => insert.endedAt - insert.startedAt),
		errors: failed.map(insert => insert.error),
		failedButReadable: failed.filter(insert => reads.some(byTable => byTable.get(insert.table).seen.has(insert.id))).map(insert => insert.id),
		lost: reads.flatMap((byTable, machine) => tables.flatMap(table => byTable.get(table).missing.map(id => `${table}/${id} on machine ${machine}`))),
		readableMs: readable - Math.min(...inserts.map(insert => insert.startedAt)),
		pends,
		fallbacks,
		requests: Object.fromEntries(KINDS.map(kind => [kind, writePhase.filter(request => request.kind === kind).length])),
		requestMs: requestMs.length === 0 ? 0 : mean(requestMs),
		sequential: arm !== 'solo' ? [] : acked.map(insert =>
			sequentialRequests(requests.filter(request => request.startedAt >= insert.startedAt && request.endedAt <= insert.endedAt))),
		// No sample at all means the loop never got round to a timer: a cell that is all processor time.
		loop: { busy, ...(loopDelay.count > 0 ? { meanMs: loopDelay.mean / 1e6, maxMs: loopDelay.max / 1e6 } : {}) },
	};
}

// ---- The grid, in the parent ----

const list = (name, fallback, parse = Number) => (process.env[name] ?? fallback).split(',').map(value => parse(value.trim()));
const nameOf = cell => `${cell.machines} machines ${cell.arm.padEnd(6)} link ${cell.linkOneWayMs} ms  indexes ${cell.indexes}  pace ${cell.paceMs} ms`;

/** The cells asked for. The paced cells of the whole grid are the bare delayed ones, and a delayed solo cell
 * brings its back-to-back zero-delay twin, which its time is checked against. */
function wantedCells() {
	const full = process.env.FULL === '1';
	const rows = Number(process.env.ROWS ?? (full ? 6 : 4));
	const arms = list('ARM', 'solo,shared,own', String);
	const indexed = list('INDEXES', full ? '0,1' : '0');
	const cells = new Map();
	const add = cell => cells.set(nameOf(cell), { ...cell, rows });
	const cross = (paces, links, indexCounts) => {
		for (const machines of list('MACHINES', full ? '2,4,8' : '2,4')) {
			for (const linkOneWayMs of links) for (const indexes of indexCounts) for (const paceMs of paces) for (const arm of arms) {
				add({ machines, arm, linkOneWayMs, indexes, paceMs });
				if (arm === 'solo' && linkOneWayMs > 0) add({ machines, arm, linkOneWayMs: 0, indexes, paceMs: 0 });
			}
		}
	};
	const links = list('LINK_MS', '0,150');
	cross(list('PACE_MS', '0'), links, indexed);
	if (full && process.env.PACE_MS === undefined && indexed.includes(0)) cross([5000], links.filter(link => link > 0), [0]);
	return [...cells.values()];
}

/** A process of its own for one repeat of `cell`, so neither a warmed-up JIT nor a leftover mesh favours a
 * later one. `loaded` settles once it has loaded its modules and waits; `run` measures and gives the result. */
function launch(cell) {
	const child = fork(fileURLToPath(import.meta.url), { env: { ...process.env, CELL: JSON.stringify(cell) } });
	const exited = once(child, 'exit');
	const loaded = Promise.race([once(child, 'message'), exited]);
	const run = async () => {
		await loaded;
		if (child.exitCode !== null) return { broken: 'the process ended before it could run' };
		let result = { broken: 'the process ended without a result' };
		child.on('message', message => { result = message; });
		const limit = setTimeout(() => {
			result = { broken: `timed out after ${CELL_LIMIT_MS / 1000} s` };
			child.kill();
		}, CELL_LIMIT_MS);
		child.send('go');
		await exited;
		clearTimeout(limit);
		return result;
	};
	return { loaded, run };
}

const seconds = ms => `${(ms / 1000).toFixed(ms < 1000 ? 3 : 2)} s`;
const spread = values => values.length < 2 ? '' : ` (${seconds(Math.min(...values))} to ${seconds(Math.max(...values))})`;

/** An error's text without the ids and numbers that make every failure look like a different one. */
const withoutIds = text => text.replace(/(?=[\w-]*\d)[\w-]{20,}/g, '<id>').replace(/\d+/g, 'N');

function tally(values) {
	const counts = new Map();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return [...counts].sort((a, b) => b[1] - a[1]);
}

/** `runs`, one per repeat, as one set of figures. */
function summarize(cell, runs) {
	const broken = runs.filter(run => run.broken).map(run => run.broken);
	const whole = runs.filter(run => !run.broken);
	const acked = whole.flatMap(run => run.ackedMs);
	const per = count => count / acked.length;
	return {
		cell, broken, whole, acked,
		medianMs: acked.length === 0 ? undefined : median(acked),
		requestMs: whole.length === 0 ? undefined : mean(whole.map(run => run.requestMs)),
		attempts: per(sum(whole.map(run => run.pends))),
		requests: KINDS.map(kind => [kind, per(sum(whole.map(run => run.requests[kind])))]),
		sequential: whole.flatMap(run => run.sequential),
		lost: whole.flatMap(run => run.lost),
	};
}

function report({ cell, broken, whole, acked, medianMs, requestMs, attempts, requests, sequential, lost }) {
	console.log(`\n${nameOf(cell)}  (${whole.length} repeats, ${acked.length} rows acknowledged)`);
	for (const reason of broken) console.log(`  NO RESULT      ${reason}`);
	if (acked.length > 0) {
		console.log(`  per insert     median ${seconds(medianMs)}${spread(whole.filter(run => run.ackedMs.length > 0).map(run => median(run.ackedMs)))}, worst ${seconds(Math.max(...acked))}, ${attempts.toFixed(2)} attempts`);
		console.log(`  requests       ${requests.filter(([, count]) => count > 0).map(([kind, count]) => `${count.toFixed(1)} ${kind}`).join(', ')} per insert, ${requestMs.toFixed(0)} ms each`);
	}
	if (sequential.length > 0) {
		console.log(`  round trips    ${[...new Set(sequential)].sort().join(' or ')} in sequence${cell.linkOneWayMs > 0 ? `, ${(medianMs / requestMs).toFixed(2)} by time` : ''}`);
	}
	if (whole.length > 0) {
		const readable = whole.map(run => run.readableMs);
		console.log(`  all readable   ${seconds(median(readable))}${spread(readable)} from the first insert, on every machine`);
		const sampled = whole.map(run => run.loop).filter(loop => loop.meanMs !== undefined);
		const delay = sampled.length === 0 ? 'no timer ran' : `${mean(sampled.map(loop => loop.meanMs)).toFixed(0)} ms mean delay, ${Math.max(...sampled.map(loop => loop.maxMs)).toFixed(0)} ms worst`;
		console.log(`  event loop     ${(100 * mean(whole.map(run => run.loop.busy))).toFixed(0)}% busy, ${delay}`);
	}
	const failedMs = whole.flatMap(run => run.failedMs);
	if (failedMs.length > 0) {
		console.log(`  FAILED         ${failedMs.length} of ${acked.length + failedMs.length} inserts, after ${seconds(Math.min(...failedMs))} to ${seconds(Math.max(...failedMs))}`);
		for (const [error, count] of tally(whole.flatMap(run => run.errors).map(withoutIds))) console.log(`                 ${count} x ${error}`);
	}
	const readableFailures = whole.flatMap(run => run.failedButReadable);
	if (readableFailures.length > 0) console.log(`  failed, yet readable: ${readableFailures.join(', ')}`);
	const fallbacks = sum(whole.map(run => run.fallbacks));
	if (fallbacks > 0) console.log(`  ${fallbacks} batched pends fell back to one per collection, which inflates the attempts`);
	if (lost.length > 0) console.log(`  LOST           acknowledged but not readable after ${READABLE_WITHIN_MS / 1000} s: ${lost.join(', ')}`);
}

/** What is wrong with a solo cell's round trips, counted and timed; nothing for any other cell. */
function soloFaults(summary, summaries) {
	const { cell, sequential, medianMs, requestMs } = summary;
	if (cell.arm !== 'solo' || cell.linkOneWayMs === 0 || medianMs === undefined) return [];
	const expected = EXPECTED_ROUND_TRIPS[cell.machines];
	const faults = [];
	if (expected !== undefined && sequential.some(count => count !== expected)) {
		faults.push(`expected ${expected} round trips in sequence per insert, counted ${sequential.join(' ')}`);
	}
	const trips = median(sequential);
	const twin = summaries.find(other => other.cell.arm === 'solo' && other.cell.machines === cell.machines
		&& other.cell.indexes === cell.indexes && other.cell.linkOneWayMs === 0 && other.cell.paceMs === 0);
	const least = trips * requestMs;
	const most = least + requestMs + (twin?.medianMs ?? 0);
	if (medianMs < least || medianMs >= most) {
		faults.push(`${trips} round trips of ${requestMs.toFixed(0)} ms explain ${seconds(least)} to ${seconds(most)}, not the median ${seconds(medianMs)}`);
	}
	return faults;
}

async function runGrid() {
	const cells = wantedCells();
	const reps = Number(process.env.REPS ?? (process.env.FULL === '1' ? 3 : 1));
	const summaries = [];
	const jobs = cells.map(cell => ({ cell, runs: [] })).flatMap(entry => Array.from({ length: reps }, () => entry));
	const finish = async (entry, launched) => {
		entry.runs.push(await launched.run());
		if (entry.runs.length < reps) return;
		const summary = summarize(entry.cell, entry.runs);
		summaries.push(summary);
		report(summary);
	};
	// Delayed cells mostly wait, so a few run at once.
	const delayed = jobs.filter(({ cell }) => cell.linkOneWayMs > 0);
	await Promise.all(Array.from({ length: Number(process.env.JOBS ?? 3) }, async () => {
		for (let entry = delayed.shift(); entry; entry = delayed.shift()) await finish(entry, launch(entry.cell));
	}));
	// Zero-delay cells are processor-bound: measured after those and one at a time, with nothing else loading.
	const undelayed = jobs.filter(({ cell }) => cell.linkOneWayMs === 0);
	while (undelayed.length > 0) {
		const batch = undelayed.splice(0, LOADED_AT_ONCE).map(entry => ({ entry, launched: launch(entry.cell) }));
		await Promise.all(batch.map(({ launched }) => launched.loaded));
		for (const { entry, launched } of batch) await finish(entry, launched);
	}

	const faults = summaries.flatMap(summary => [
		...summary.broken,
		...(summary.lost.length > 0 ? [`lost ${summary.lost.length} acknowledged rows`] : []),
		...soloFaults(summary, summaries),
	].map(fault => `${nameOf(summary.cell)}: ${fault}`));
	console.log(faults.length === 0 ? '\nAll checks passed.' : `\nCHECKS FAILED\n  ${faults.join('\n  ')}`);
	process.exit(faults.length === 0 ? 0 : 1);
}

if (process.env.CELL) {
	process.send('loaded');
	await once(process, 'message');
	const result = await runCell(JSON.parse(process.env.CELL));
	process.send(result, () => process.exit(0));
} else {
	await runGrid();
}
