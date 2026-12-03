import { describe, expect, it } from 'vitest';
import { createMessagingIdentity, exportPublicKeyBundle, createEncryptedConvCapsule } from '../web/crypto/platho-crypto.mjs';
import { outgoingRecordShard, incomingRecordShards } from '../web/conv-discovery.mjs';
import { buildConvPublishWalletMessage } from '../web/conv-lane-send.mjs';
import { createConvReadLane } from '../web/conv-lane.mjs';
import { CONV_READ_OPCODES } from '../web/conv-lane-read.mjs';
import { CONV_PUBLISH_VALUE } from '../web/publish-price.mjs';
import { addrKey } from '../web/shard-discovery.mjs';
import { serializeBoc } from '../web/pwa-contract-transactions.mjs';
import { createShardAcceptedMessagesReader } from '../web/shard-rpc.mjs';
import { readFileSync } from 'node:fs';
import { code } from './helpers/source';


const keyIdA = new Uint8Array(32).fill(0x11);
const keyIdB = new Uint8Array(32).fill(0x22);
const CREATED = 1_790_000_000;
const EPOCH = Math.floor(CREATED / 86400);
const b64 = (cell: any) => Buffer.from(serializeBoc(cell)).toString('base64');

async function wall({ root, refused, keptEvery, maxPasses, reopenEvery = 0, declineUp = 0 }:
  { root: Uint8Array, refused: number, keptEvery: number, maxPasses: number, reopenEvery?: number, declineUp?: number }) {
  const A: any = await createMessagingIdentity();
  const B: any = await createMessagingIdentity();
  const route = await outgoingRecordShard({ kRoot: root, selfKeyId: keyIdA, peerKeyId: keyIdB, createdAtSec: CREATED });
  const capsule = await createEncryptedConvCapsule('a row of ours', exportPublicKeyBundle(B.encryptionKeyPair), A, route.bucketKey, {});
  const publish = async (seq: number) => {
    const built = await buildConvPublishWalletMessage({ writePublicKey: route.writePublicKey, writeSecret: route.writeSecret, seq, epoch: route.epoch, capsule, value: CONV_PUBLISH_VALUE });
    return { body: b64(built.body), to: built.to };
  };
  const one = await publish(1);
  const all = await incomingRecordShards({ kRoot: root, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0 });
  const shards = all.filter((b: any) => addrKey(b.address) === addrKey(one.to)).map((b: any) => ({ ...b, laneGeneration: 18 }));
  const txs: any[] = [{ lt: 100n, now: CREATED + 10, aborted: false, body: one.body }];
  let next = 2;
  let lt = 1000n;
  for (let i = 0; i < refused; i += 1) {
    txs.push({ lt: lt += 1n, now: CREATED + 600, aborted: true, body: one.body });
    if ((i + 1) % keptEvery === 0) txs.push({ lt: lt += 1n, now: CREATED + 600, aborted: false, body: (await publish(next++)).body });
  }
  let tick = 9_000_000n;
  let ups = 0;
  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    const limit = Number(u.searchParams.get('limit'));
    const end = u.searchParams.get('end_lt') == null ? null : BigInt(u.searchParams.get('end_lt')!);
    const start = u.searchParams.get('start_lt') == null ? null : BigInt(u.searchParams.get('start_lt')!);
    if (start !== null && declineUp > 0 && (ups += 1) % Math.round(1 / declineUp) === 0) return new Response('{}', { status: 500 });
    const rows: any[] = [];
    for (const t of (start === null ? [...txs].reverse() : txs)) {
      if ((end !== null && t.lt > end) || (start !== null && t.lt < start)) continue;
      rows.push({ lt: String(t.lt), now: t.now, description: { aborted: t.aborted }, in_msg: { source: '0:' + 'ab'.repeat(32), opcode: null, message_content: { body: t.body } } });
      if (rows.length >= limit) break;
    }
    return new Response(JSON.stringify({ transactions: rows }), { status: 200 });
  };
  const reader = createShardAcceptedMessagesReader({ endpoint: 'https://toncenter.invalid/api/v3/', fetch: fetchImpl, opcode: CONV_READ_OPCODES, strict: true,
    requestOptions: { requestSpacingMs: 0, skipIfRateLimited: false, rateLimitRetries: 0, rateLimitKey: `cursor-${refused}-${keptEvery}-${reopenEvery}-${declineUp}` } } as any);
  let lane = createConvReadLane({ readMessagesWithSource: reader });
  const seqs = new Set<string>();
  let passes = 0;
  let open = true;
  let held = 0;
  while (open && passes < maxPasses) {
    if (reopenEvery > 0 && passes > 0 && passes % reopenEvery === 0) {
      const kept = JSON.parse(JSON.stringify(lane.exportMarks()));
      lane = createConvReadLane({ readMessagesWithSource: reader });
      lane.importMarks(kept);
    }
    txs.push({ lt: tick += 1n, now: CREATED + 700, aborted: true, body: one.body });
    const gaps: any[] = [];
    let failed = false;
    const rows = await lane.readIncoming({ kRoot: root, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0, shards,
      states: new Map([[addrKey(shards[0].address), { lastLt: String(tick) }]]), knownSeqOf: () => held,
      onShardGap: (_a: any, info: any) => gaps.push(info), onShardFailed: () => { failed = true; } });
    for (const r of rows) seqs.add(String(r.seq));
    passes += 1;
    open = gaps.length > 0 || failed;
    if (failed) continue;
    if (gaps.length > 0) held = Math.max(held, Number(gaps[0]?.safeSeq ?? held));
    else for (const r of rows) held = Math.max(held, Number(r.seq));
  }
  return { passes, open, rows: seqs.size, kept: next - 1 };
}

describe('one cursor a shard, read upward', () => {
  it('CUR-01: the app reopened every ten passes during a walk goes on from where it stood — the walk closes, every kept row handed', async () => {
    const walked = await wall({ root: new Uint8Array(32).fill(0x81), refused: 25_000, keptEvery: 255, maxPasses: 120, reopenEvery: 10 });
    expect(walked.open, JSON.stringify(walked)).toBe(false);
    expect(walked.rows, 'every kept row handed over').toBe(walked.kept);
    expect(walked.passes, `nothing read twice but a pass's worth at a reopen - ${JSON.stringify(walked)}`).toBeLessThanOrEqual(62);
  }, 600_000);

  it('CUR-02: a third of the pages up declined — the walk stands where its last page stopped, and closes with every kept row', async () => {
    const walked = await wall({ root: new Uint8Array(32).fill(0x82), refused: 5_000, keptEvery: 120, maxPasses: 120, declineUp: 1 / 3 });
    expect(walked.open, JSON.stringify(walked)).toBe(false);
    expect(walked.rows, 'every kept row handed over').toBe(walked.kept);
  }, 600_000);

  it('CUR-03: a walk up answered below its start_lt, or out of order, is a read that failed — never a page, never the end of the shard', async () => {
    const answer = (lts: number[]) => async () => new Response(JSON.stringify({ transactions: lts.map((lt) => ({ lt: String(lt), now: CREATED, description: { aborted: true },
      in_msg: { source: null, opcode: null, message_content: { body: 'te6cckEBAQEAAgAAAEysuc0=' } } })) }), { status: 200 });
    const reader = (fetchImpl: any) => createShardAcceptedMessagesReader({ endpoint: 'https://toncenter.invalid/api/v3/', fetch: fetchImpl, strict: true,
      requestOptions: { requestSpacingMs: 0, skipIfRateLimited: false, rateLimitRetries: 0, rateLimitKey: 'cursor-guard' } } as any);
    const address = '0:' + 'cd'.repeat(32);
    await expect(reader(answer([1, 2, 3]))(address, { startLt: '500' })).rejects.toThrow(/below its start_lt/);
    await expect(reader(answer([900, 800, 700]))(address, { startLt: '500' })).rejects.toThrow(/out of order/);
    const page: any = await reader(answer([500, 501, 502]))(address, { startLt: '500' });
    expect([page.rawCount, page.rawOldestLt, page.rawNewestLt]).toEqual([3, '500', '502']);
  });

  it('CUR-04 (round 256 — G1-259): the conversations lend the lane, and their gate before decrypting, what this session walked through with no hole under it', () => {
    const app = code(readFileSync('web/app.js', 'utf8'));
    expect(app).toContain('return walked === undefined ? floored : Math.max(floored, Math.min(walked, convBucketSeqMarks.get(bucketAddress) ?? -1));');
    expect(app).toContain('knownSeqOf: forceFull ? () => 0 : convBucketReadThrough,');
    expect(app).toContain('if (!forceFull && seqUsable && foundSeq <= convBucketReadThrough(bucket)) { seqSkipped += 1; continue; }');
    expect(app).toContain('if (gapSafeSeq.has(bucket) && capped >= 0) convWalkedThrough.set(bucket, Math.max(convWalkedThrough.get(bucket) ?? -1, capped));');
    expect(app.match(/convBucketSeqMarks\.clear\(\);\s*convGapFloors\.clear\(\);\s*convWalkedThrough\.clear\(\);/g)?.length).toBe(2);
  });
});

