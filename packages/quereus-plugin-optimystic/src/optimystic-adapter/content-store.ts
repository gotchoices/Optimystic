/**
 * The plugin's blob service seen through Quereus's content-store contract: what
 * `db.getTable(schema, table)!.getContentStore()` hands a host
 * (`@quereus/quereus/docs/module-content-store.md`, docs/blobs.md §SQL).
 *
 * A wrapper rather than making {@link SqlBlobService} implement `ContentStore` itself: the two
 * surfaces share three method names but not their error vocabularies — `plugin.blobs.read` goes on
 * throwing `BlobUnavailableError` and `BlobCorruptError`, which existing callers match on — so one
 * object cannot be both. Nothing about how blobs are stored, pinned, swept or moved differs between
 * the two views; this is the same service with Quereus's errors at its edge.
 */

import {
	ContentCorruptError,
	ContentUnavailableError,
	QuereusError,
	StatusCode,
	resolveContentReadRange,
} from '@quereus/quereus';
import type {
	ContentLocality,
	ContentPutOptions,
	ContentPutResult,
	ContentReadOptions,
	ContentStat,
	ContentStatOptions,
	ContentStore,
} from '@quereus/quereus';
import { BlobCorruptError, BlobRefError, BlobUnavailableError, parseBlobRef } from '@optimystic/db-core';
import type { BlobRef, BlobStat } from '@optimystic/db-core';
import type { SqlBlobService } from './sql-blob-service.js';
import { createLogger } from '../logger.js';

const log = createLogger('blob');

/** What a reference whose whereabouts this machine cannot name reads as. */
const UNKNOWN_LOCALITY: Exclude<ContentLocality, 'here'> = 'unknown';

export class OptimysticContentStore implements ContentStore {
	/**
	 * The richer service the three methods below are the common part of, as a documented extra the
	 * contract anticipates ("a module may return an object with more on it … a host that wants them
	 * narrows the type itself"). It closes a real gap: `ContentPutOptions` carries only `signal`, so
	 * a host that needs an explicit pin owner, path access, pins or durability events has nowhere
	 * else to reach them from a table handle.
	 */
	constructor(readonly blobs: SqlBlobService) {}

	/**
	 * Straight to {@link SqlBlobService.put}, so the pin rules are exactly `plugin.blobs.put`'s:
	 * the owner label is chosen when the put starts and names the transaction open at that moment.
	 * A host that needs an explicit owner goes through {@link blobs}, which `ContentPutOptions` has
	 * no field for.
	 */
	async put(source: AsyncIterable<Uint8Array>, options?: ContentPutOptions): Promise<ContentPutResult> {
		const { ref, size } = await this.blobs.put(source, { signal: options?.signal });
		return { ref, size };
	}

	/**
	 * The underlying `BlobStat` unchanged: its `ref`, `size` and `locality` are already the
	 * contract's three fields with the contract's exact locality union, and its `heldBytes` and
	 * `durability` are the richer-object case the contract permits.
	 */
	async stat(ref: string, options?: ContentStatOptions): Promise<ContentStat> {
		try {
			return await this.blobs.stat(parseBlobRef(ref), { probe: options?.probe });
		} catch (error) {
			throw await this.asContentError(error, ref);
		}
	}

	/**
	 * Ordered by the contract, and an `async function*` because that is what makes the CALL itself
	 * infallible ([D1]): nothing below runs until the consumer's first `next()`.
	 *
	 * The options are checked before the reference's form ([D2]) — our own reader throws
	 * `RangeError` over the same `Number.isSafeInteger && >= 0` predicate, so checking here is what
	 * makes the engine's `MisuseError` what a host sees.
	 */
	async *read(ref: string, options?: ContentReadOptions): AsyncIterable<Uint8Array> {
		const range = resolveContentReadRange(options);
		let blobRef: BlobRef;
		try {
			blobRef = parseBlobRef(ref);
		} catch (error) {
			throw await this.asContentError(error, ref);
		}
		// Required, not an optimization: [D3] completes a length-0 read without consulting the
		// content, and our reader loads the root piece before it looks at the range — so without this
		// a length-0 read of an unheld reference would fail unavailable.
		if (range.length === 0) return;
		try {
			yield* this.blobs.read(blobRef, {
				offset: range.offset,
				length: range.length,
				from: options?.from,
				waitMs: options?.waitMs,
				signal: options?.signal,
			});
		} catch (error) {
			if (await this.selectsNothingPastTheEnd(error, blobRef, range.offset)) return;
			throw await this.asContentError(error, ref);
		}
	}

	/**
	 * The one divergence between `clipContentRange`, where an `offset` at or past the size selects
	 * nothing, and `clampRange` in `packages/db-core/src/blob/reader.ts`, which throws `RangeError`
	 * for an offset strictly past the size. That throw is relied on across
	 * `packages/db-p2p/src/blob/blob-fetcher.ts` and `blob-fetch-session.ts` and pinned by
	 * `packages/db-core/test/blob-reader.spec.ts`, so it is not this adapter's to change: the
	 * divergence is closed here instead, by completing the read empty. Nothing has been yielded —
	 * `clampRange` runs before the first chunk — so there is nothing to take back.
	 *
	 * The cause is CONFIRMED rather than blanket-swallowed: `blob-fetch-session.ts` raises a
	 * `RangeError` of its own for a piece outside a fetched range, and swallowing that would turn a
	 * fault into a silently empty read. An offset past the end of content this machine does not hold
	 * still fails unavailable, which is honest — the size is not knowable without the content.
	 */
	private async selectsNothingPastTheEnd(error: unknown, ref: BlobRef, offset: number): Promise<boolean> {
		if (!(error instanceof RangeError)) return false;
		const size = (await this.statOrUndefined(ref))?.size;
		return size !== undefined && offset >= size;
	}

	/**
	 * The three error types the two vocabularies share a meaning for, each carrying the original as
	 * its `cause` so `BlobUnavailableReason` and `BlobCorruptReason` stay reachable, and reusing the
	 * original message so the reason is in the text too. Everything else is returned untouched — an
	 * abort must stay an abort, which `isAbortError` tests by name.
	 *
	 * Returns the error rather than throwing it, so each caller reads `throw await …` and no path
	 * can forget to rethrow.
	 */
	private async asContentError(error: unknown, ref: string): Promise<unknown> {
		if (error instanceof BlobUnavailableError) {
			return new ContentUnavailableError(ref, await this.localityNow(error.ref), error.message, error);
		}
		if (error instanceof BlobCorruptError) {
			// `ContentCorruptError` requires a `ref` where `BlobCorruptError.ref` is optional (a piece
			// can be checked without knowing which blob asked), so the caller's is what names it.
			return new ContentCorruptError(ref, error.message, error);
		}
		if (error instanceof BlobRefError) {
			// The code the contract names for text that is not a reference — and the one
			// `BLOBREF_TYPE.validate` already produces when such text is written to a row, so the
			// store refuses exactly what the column refuses.
			return new QuereusError(error.message, StatusCode.MISMATCH, error);
		}
		return error;
	}

	/**
	 * `ContentUnavailableError`'s locality, read at the moment of mapping.
	 *
	 * NOTE: accepted tradeoff — a static map from `BlobUnavailableReason` to a locality was weighed
	 * and rejected. The reasons do not determine locality: `not-here` means "`from: 'here'` was
	 * asked and the blob is not whole here", which is `'partial'` for a half-held blob and
	 * `'unknown'` for one this machine has never seen, and `cohort-unreachable` is what a
	 * single-machine backend answers for a reference it simply does not have. A static map would lie
	 * in one direction or the other; this costs one record read, on a failure path only. Revisit if
	 * a read that is failing anyway ever cannot afford it.
	 */
	private async localityNow(ref: BlobRef): Promise<Exclude<ContentLocality, 'here'>> {
		const locality = (await this.statOrUndefined(ref))?.locality;
		// A `stat` that itself failed says nothing about where the bytes are.
		if (locality === undefined) return UNKNOWN_LOCALITY;
		// `ContentUnavailableError`'s locality excludes 'here': a blob the service calls whole-here
		// yet could not read is, as far as the read got, partly here.
		return locality === 'here' ? 'partial' : locality;
	}

	/**
	 * A non-probing `stat`, or `undefined` when even that fails — this runs while an error is
	 * already being reported, so a second failure must not replace the first one the caller is owed.
	 */
	private async statOrUndefined(ref: BlobRef): Promise<BlobStat | undefined> {
		try {
			return await this.blobs.stat(ref);
		} catch (error) {
			log('blob:content-store-stat-failed %s %o', ref, error);
			return undefined;
		}
	}
}
