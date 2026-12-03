
import { incomingRecordShards } from './conv-discovery.mjs?v=111';
import {
  parseCapsulePublishBody, convChainEntryFromParsed, verifyConvWriteSignature, convReadOpcodesForGeneration, convHeader0BucketKey, convFrameCommitOfParsed,
} from './conv-lane-read.mjs?v=130';
import { computeKEpoch, computeBucketKey } from './crypto/conv-routing.mjs?v=9';
import { changeMarkerOf } from './shard-reader.mjs?v=115';
import { addrKey } from './shard-discovery.mjs?v=110';

const CONV_SHARD_MESSAGE_PAGE_LIMIT = 128;
const rowsAnswered = (rows) => (Number.isFinite(rows?.rawCount) ? rows.rawCount : (rows?.length ?? 0));

const CONV_MAX_OLDER_BODY_PAGES = 4;

const CONV_MAX_OLDER_BODY_PAGES_FULL = 32;
const convGapWarnedShards = new Set();
const CONV_REVISIT_MAX = 64;

export function createConvReadLane({ readMessagesWithSource, verifyWriteSig = true, markLimit = 512 } = {}) {
  if (typeof readMessagesWithSource !== 'function') throw new Error('createConvReadLane requires readMessagesWithSource');

  const shardMarks = new Map();
  const SHARD_MARK_LIMIT = Math.max(64, Number(markLimit) || 512);
  const laneStats = { read: 0, skipped: 0, absent: 0, failed: 0 };

  const cursors = new Map();
  const pendingRows = new Map();

  function markShard(key, marker) {
    if (!key || marker === null || marker === undefined) return;
    shardMarks.delete(key);
    shardMarks.set(key, marker);
    while (shardMarks.size > SHARD_MARK_LIMIT) {
      const oldest = shardMarks.keys().next();
      if (oldest.done) break;
      shardMarks.delete(oldest.value);
    }
  }
  function noteCursor(key, cursor) {
    cursors.delete(key);
    cursors.set(key, cursor);
    while (cursors.size > SHARD_MARK_LIMIT) {
      const oldest = cursors.keys().next();
      if (oldest.done) break;
      cursors.delete(oldest.value);
      pendingRows.delete(oldest.value);
    }
  }

  return {
    forgetShard(address, { refused = false, keepCursor = false } = {}) {
      if (!address) return;
      void refused;
      try {
        const key = addrKey(address);
        shardMarks.delete(key);
        if (!keepCursor) { cursors.delete(key); pendingRows.delete(key); }
      } catch { }
    },

    exportMarks() {
      const out = [];
      for (const key of new Set([...shardMarks.keys(), ...cursors.keys()])) {
        const cursor = cursors.get(key);
        const settled = cursor && cursor.settled > 0n ? String(cursor.settled) : null;
        const held = cursor ? [...new Set([...(pendingRows.get(key)?.keys() ?? []), ...(cursor.revisit ?? [])])] : [];
        if (settled !== null && cursor.explored > cursor.settled && held.length > 0 && held.length <= CONV_REVISIT_MAX) {
          out.push([key, shardMarks.get(key) ?? '', settled, String(cursor.explored), held]);
        } else if (settled !== null) out.push([key, shardMarks.get(key) ?? '', settled]);
        else if (shardMarks.has(key)) out.push([key, shardMarks.get(key)]);
      }
      return out;
    },
    importMarks(entries) {
      let taken = 0;
      for (const entry of entries ?? []) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') continue;
        if (shardMarks.has(entry[0]) || cursors.has(entry[0])) continue;
        if (entry[1] !== '') markShard(entry[0], entry[1]);
        if (typeof entry[2] === 'string' && /^[0-9]{1,20}$/.test(entry[2])) {
          const settled = BigInt(entry[2]);
          const revisit = Array.isArray(entry[4])
            ? [...new Set(entry[4].filter((lt) => typeof lt === 'string' && /^[0-9]{1,20}$/.test(lt)))].slice(0, CONV_REVISIT_MAX) : [];
          const explored = typeof entry[3] === 'string' && /^[0-9]{1,20}$/.test(entry[3]) && BigInt(entry[3]) > settled && revisit.length > 0
            ? BigInt(entry[3]) : settled;
          noteCursor(entry[0], { settled, explored, ...(revisit.length > 0 ? { revisit } : {}) });
        }
        taken += 1;
      }
      return taken;
    },

    shardReadStats() {
      let pending = 0;
      for (const rows of pendingRows.values()) pending += rows.size;
      return { ...laneStats, marks: shardMarks.size, cursors: cursors.size, pending };
    },

    async readIncoming({ kRoot, selfKeyId, peerKeyId, epochNow, windowW, shards = null, states = null, knownSeqOf = null, onShardFailed = null, onShardGap = null, onShardRead = null, fullWalk = false, bindBucket = false, nowSec = null }) {
      if (bindBucket && !kRoot) throw new Error('readIncoming: bindBucket needs kRoot');
      const bucketKeys = new Map();
      const bucketKeyOf = async (bucket) => {
        if (!bucketKeys.has(bucket.address)) {
          const bytes = await computeBucketKey(await computeKEpoch(kRoot, Number(bucket.epoch)), bucket.dir, Number(bucket.epoch));
          bucketKeys.set(bucket.address, BigInt(`0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`));
        }
        return bucketKeys.get(bucket.address);
      };
      const shardFailed = (address, error) => {
        laneStats.failed += 1;
        try { onShardFailed?.(address, error); } catch { }
      };
      const buckets = shards ?? await incomingRecordShards({ kRoot, selfKeyId, peerKeyId, epochNow, windowW });
      const out = [];
      for (const bucket of buckets) {
        const key = addrKey(bucket.address);
        let marker = null;
        let stateLastLt = null;
        if (states) {
          const state = states.get(key);
          if (!state) { laneStats.absent += 1; continue; }
          if (state.deferred === true) { shardFailed(bucket.address, new Error('the state probe for this shard failed this pass')); continue; }
          if ((state.lastLt ?? state.dataHash ?? null) !== null) {
            marker = changeMarkerOf(state);
            try { stateLastLt = state.lastLt == null ? null : BigInt(state.lastLt); } catch { stateLastLt = null; }
            if (shardMarks.get(key) === marker) { markShard(key, marker); laneStats.skipped += 1; continue; }
          }
        }
        const shardOpcodes = convReadOpcodesForGeneration(bucket.laneGeneration);
        let messages;
        try { messages = await readMessagesWithSource(bucket.address, { opcode: shardOpcodes }); } catch (error) { shardFailed(bucket.address, error); continue; }
        laneStats.read += 1;
        const known = typeof knownSeqOf === 'function' ? Number(knownSeqOf(bucket.address)) : NaN;
        const mark = Number.isFinite(known) ? Math.max(known, 0) : NaN;
        const verified = new Map();
        const isOurs = async (row) => {
          const cell = row?.bodyCell;
          if (!cell) return null;
          if (verified.has(cell)) return verified.get(cell);
          const parsed = parseCapsulePublishBody(cell);
          let answer = null;
          if (parsed) {
            answer = (!verifyWriteSig
              || await verifyConvWriteSignature(parsed, bucket.writePublicKey, bucket.epoch,
                bucket.boundary === undefined ? {} : { boundary: bucket.boundary })) ? parsed : null;
          }
          verified.set(cell, answer);
          return answer;
        };
        const ltOfRow = (row) => { try { return row?.createdLt == null ? null : BigInt(row.createdLt); } catch { return null; } };
        const extremeLtOf = (rows, newest) => {
          let at = null;
          for (const row of rows ?? []) { const lt = ltOfRow(row); if (lt !== null && (at === null || (newest ? lt > at : lt < at))) at = lt; }
          return at;
        };
        const pending = pendingRows.get(key) ?? new Map();
        for (const [lt, held] of [...pending]) if (!Number.isFinite(known) || Number(held.seq) <= known) pending.delete(lt);
        const cursor = cursors.get(key) ?? { settled: 0n, explored: 0n };
        let explored = cursor.explored;
        const windowOldestLt = messages?.rawOldestLt != null ? BigInt(messages.rawOldestLt) : extremeLtOf(messages, false);
        const windowNewestLt = messages?.rawNewestLt != null ? BigInt(messages.rawNewestLt) : extremeLtOf(messages, true);
        let whole = rowsAnswered(messages) < CONV_SHARD_MESSAGE_PAGE_LIMIT || windowOldestLt === null || explored >= windowOldestLt - 1n;
        let pagedBack = 0;
        let olderReadFailed = null;
        const walkedUp = [];
        let meet = windowOldestLt === null ? null : windowOldestLt - 1n;
        if (!whole) {
          try {
            const top = await readMessagesWithSource(bucket.address, { endLt: String(windowOldestLt - 1n), opcode: shardOpcodes });
            pagedBack += 1;
            laneStats.pagedBack = (laneStats.pagedBack ?? 0) + 1;
            walkedUp.push(...top);
            const foot = top?.rawOldestLt != null ? BigInt(top.rawOldestLt) : extremeLtOf(top, false);
            if (foot !== null) meet = foot - 1n;
            if (rowsAnswered(top) < CONV_SHARD_MESSAGE_PAGE_LIMIT || (foot !== null && foot <= explored + 1n)) whole = true;
          } catch (error) { olderReadFailed = error ?? new Error('the page under the window failed'); }
        }
        if (!whole && !olderReadFailed) {
          const walkFull = typeof fullWalk === 'function' ? fullWalk(bucket.address) === true : fullWalk === true;
          const pageCap = walkFull ? CONV_MAX_OLDER_BODY_PAGES_FULL : CONV_MAX_OLDER_BODY_PAGES;
          let climbed = 0;
          while (climbed < pageCap) {
            let page;
            try { page = await readMessagesWithSource(bucket.address, { startLt: String(explored + 1n), opcode: shardOpcodes }); } catch (error) { olderReadFailed = error ?? new Error('a page up the shard failed'); break; }
            pagedBack += 1;
            climbed += 1;
            laneStats.pagedBack = (laneStats.pagedBack ?? 0) + 1;
            walkedUp.push(...page);
            const top = page?.rawNewestLt != null ? BigInt(page.rawNewestLt) : extremeLtOf(page, true);
            if (rowsAnswered(page) === 0 || top === null || top <= explored) { whole = true; break; }
            explored = top;
            if (rowsAnswered(page) < CONV_SHARD_MESSAGE_PAGE_LIMIT || explored >= meet) { whole = true; break; }
          }
        }
        const revisit = (Array.isArray(cursor.revisit) ? cursor.revisit : []).filter((lt) => /^\d{1,20}$/.test(String(lt)))
          .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0));
        let reachedTo = null;
        for (const lt of revisit) {
          if (olderReadFailed) break;
          if (reachedTo !== null && BigInt(lt) <= reachedTo) continue;
          let page;
          try { page = await readMessagesWithSource(bucket.address, { startLt: lt, opcode: shardOpcodes }); } catch (error) { olderReadFailed = error ?? new Error('a page at a held row failed'); break; }
          pagedBack += 1;
          laneStats.pagedBack = (laneStats.pagedBack ?? 0) + 1;
          walkedUp.push(...page);
          const top = page?.rawNewestLt != null ? BigInt(page.rawNewestLt) : extremeLtOf(page, true);
          reachedTo = rowsAnswered(page) < CONV_SHARD_MESSAGE_PAGE_LIMIT ? (2n ** 64n) : (top ?? BigInt(lt));
        }
        if (whole && windowNewestLt !== null && windowNewestLt > explored) explored = windowNewestLt;
        const gapRemains = !whole && !olderReadFailed;
        const listed = new Map();
        for (const row of [...(messages ?? []), ...walkedUp]) {
          const lt = ltOfRow(row);
          const id = lt === null ? `?${listed.size}` : String(lt);
          if (!listed.has(id)) listed.set(id, row);
        }
        for (const [lt, held] of pending) if (!listed.has(lt)) listed.set(lt, held.row);
        const candidates = [];
        for (const row of listed.values()) {
          const parsed = await isOurs(row);
          if (!parsed) continue;
          if (bindBucket && convHeader0BucketKey(parsed.header0) !== await bucketKeyOf(bucket)) continue;
          candidates.push({ row, parsed });
        }
        let safeSeq = Number.isFinite(known) ? known : null;
        for (const { row, parsed } of candidates) {
          const lt = ltOfRow(row);
          const seq = Number(parsed.seq);
          if (lt === null || !Number.isFinite(seq)) continue;
          if (Number.isFinite(known) && seq > known) pending.set(String(lt), { row, seq });
          if (lt <= explored && (safeSeq === null || seq > safeSeq)) safeSeq = seq;
        }
        if (pending.size > 0) pendingRows.set(key, pending); else pendingRows.delete(key);
        let settled = explored;
        for (const lt of pending.keys()) { const below = BigInt(lt) - 1n; if (below < settled) settled = below; }
        noteCursor(key, { settled: settled < 0n ? 0n : settled, explored, ...(olderReadFailed && revisit.length > 0 ? { revisit } : {}) });
        if (olderReadFailed) { shardFailed(bucket.address, olderReadFailed); continue; }
        if (gapRemains) {
          laneStats.gaps = (laneStats.gaps ?? 0) + 1;
          try { onShardGap?.(bucket.address, { known: mark, explored: String(explored), safeSeq, pending: [...pending].map(([lt, held]) => [lt, Number(held.seq)]) }); } catch { }
          if (!convGapWarnedShards.has(key)) {
            convGapWarnedShards.add(key);
            console.warn('[conv] incoming shard outran the reader — walked up to lt', String(explored), 'this pass in', pagedBack, 'pages; said once for', bucket.address);
          }
        }
        const keptRows = candidates;
        if (marker !== null && whole && !(stateLastLt !== null && (windowNewestLt === null || windowNewestLt < stateLastLt))) markShard(key, marker);
        try { onShardRead?.(bucket.address, { gap: gapRemains, pending: [...pending].map(([lt, held]) => [lt, Number(held.seq)]) }); } catch { }
        const firstOfSeq = new Map();
        const copiesOfSeq = new Map();
        for (const candidate of keptRows) {
          const { row, parsed } = candidate;
          const seqKey = String(parsed.seq);
          let lt = null;
          try { lt = row?.createdLt == null ? null : BigInt(row.createdLt); } catch { lt = null; }
          const held = firstOfSeq.get(seqKey);
          if (!held || held.lt === null || (lt !== null && lt < held.lt)) firstOfSeq.set(seqKey, { row, parsed, lt, candidate });
          if (!copiesOfSeq.has(seqKey)) copiesOfSeq.set(seqKey, []);
          copiesOfSeq.get(seqKey).push({ row, parsed, lt, candidate });
        }
        const commitOf = async (c) => (c.candidate.commit ?? (c.candidate.commit = await convFrameCommitOfParsed(c.parsed)));
        const byLt = (a, b) => (a.lt === null ? 1 : b.lt === null ? -1 : (a.lt < b.lt ? -1 : a.lt > b.lt ? 1 : 0));
        const payerOf = (c) => ({ source: c.row?.source ?? null, ...(c.parsed.payer ? { payer: c.parsed.payer } : {}) });
        for (const chosen of firstOfSeq.values()) {
          const { row, parsed } = chosen;
          const all = copiesOfSeq.get(String(parsed.seq)) ?? [chosen];
          let copies = [payerOf(chosen)];
          if (all.length > 1) {
            const commit = await commitOf(chosen);
            const same = [];
            for (const c of all) if (c === chosen || await commitOf(c) === commit) same.push(c);
            copies = same.sort(byLt).map(payerOf);
          }
          const createdAt = Number(row?.createdAt);
          out.push({
            epoch: bucket.epoch,
            dir: bucket.dir,
            address: bucket.address,
            seq: parsed.seq === undefined || parsed.seq === null ? null : String(parsed.seq),
            entry: convChainEntryFromParsed(parsed),
            createdAt: Number.isFinite(Number(createdAt)) && Number(createdAt) > 0 ? Number(createdAt) : null,
            source: row?.source ?? null,
            ...(parsed.payer ? { payer: parsed.payer } : {}),
            copies,
          });
        }
      }
      return out;
    },
  };
}
