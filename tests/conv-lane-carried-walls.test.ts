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


const keyIdA = new Uint8Array(32).fill(0x11);
const keyIdB = new Uint8Array(32).fill(0x22);
const CREATED = 1_790_000_000;
const EPOCH = Math.floor(CREATED / 86400);
const b64 = (cell: any) => Buffer.from(serializeBoc(cell)).toString('base64');

async function wallWalk({ root, refused, keptEvery, keptOnTop = 0, maxPasses, forgetEachGap = false, burst = 1, burstPasses = 0, burstFrom = 0 }:
  { root: Uint8Array, refused: number, keptEvery: number, keptOnTop?: number, maxPasses: number, forgetEachGap?: boolean, burst?: number, burstPasses?: number, burstFrom?: number }) {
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
    txs.push({ lt: lt += 1n, now: CREATED + 600 + Math.floor(i / 10), aborted: true, body: one.body });
    if ((i + 1) % keptEvery === 0) txs.push({ lt: lt += 1n, now: CREATED + 600 + Math.floor(i / 10), aborted: false, body: (await publish(next++)).body });
  }
  for (let i = 0; i < keptOnTop; i += 1) txs.push({ lt: lt += 1n, now: CREATED + 600 + Math.floor(refused / 10), aborted: false, body: (await publish(next++)).body });
  txs.sort((x, y) => (x.lt > y.lt ? -1 : 1));
  let clock = CREATED + 1200 + Math.floor(refused / 10);
  let tick = 9_000_000n;
  const fetchImpl = async (url: string) => {
    const u = new URL(url);
    const limit = Number(u.searchParams.get('limit'));
    const end = u.searchParams.get('end_lt') == null ? null : BigInt(u.searchParams.get('end_lt')!);
    const start = u.searchParams.get('start_lt') == null ? null : BigInt(u.searchParams.get('start_lt')!);
    const rows: any[] = [];
    for (const t of (start === null ? txs : [...txs].reverse())) {
      if (t.now > clock || (end !== null && t.lt > end) || (start !== null && t.lt < start)) continue;
      rows.push({ lt: String(t.lt), now: t.now, description: { aborted: t.aborted }, in_msg: { source: '0:' + 'ab'.repeat(32), opcode: null, message_content: { body: t.body } } });
      if (rows.length >= limit) break;
    }
    return new Response(JSON.stringify({ transactions: rows }), { status: 200 });
  };
  const reader = createShardAcceptedMessagesReader({ endpoint: 'https://toncenter.invalid/api/v3/', fetch: fetchImpl, opcode: CONV_READ_OPCODES, strict: true,
    requestOptions: { requestSpacingMs: 0, skipIfRateLimited: false, rateLimitRetries: 0, rateLimitKey: `walls-${refused}-${keptEvery}-${keptOnTop}-${forgetEachGap}-${burst}-${burstFrom}` } } as any);
  const lane = createConvReadLane({ readMessagesWithSource: reader });
  const seqs = new Set<string>();
  let closing = new Set<string>();
  let passes = 0;
  let gap = true;
  let mostWhileOpen = 0;
  let held = 0;
  while (gap && passes < maxPasses) {
    clock += 60;
    const landing = passes >= burstFrom && passes < burstFrom + burstPasses ? burst : 1;
    for (let i = 0; i < landing; i += 1) txs.unshift({ lt: tick += 1n, now: clock - 30, aborted: true, body: one.body });
    const gaps: any[] = [];
    const rows = await lane.readIncoming({ kRoot: root, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0, shards,
      states: new Map([[addrKey(shards[0].address), { lastLt: String(txs[0].lt) }]]), knownSeqOf: () => held, onShardGap: (a: any, info: any) => gaps.push(info) });
    for (const r of rows) seqs.add(String(r.seq));
    closing = new Set(rows.map((r: any) => String(r.seq)));
    passes += 1;
    gap = gaps.length > 0;
    if (gap) held = Math.max(held, Number(gaps[0]?.safeSeq ?? held));
    else for (const r of rows) held = Math.max(held, Number(r.seq));
    if (gap) mostWhileOpen = Math.max(mostWhileOpen, rows.length);
    if (gap && forgetEachGap) lane.forgetShard(shards[0].address, { keepCursor: true });
  }
  return { passes, gap, rows: seqs.size, closing: closing.size, kept: next - 1, mostWhileOpen };
}

describe('the pages a walk cut short carried', () => {
  it('R251-WALL-01 (G5-242): every other page holding one row of ours — the junk and the walked pages are one run, and the walk is read whole', async () => {
    const walked = await wallWalk({ root: new Uint8Array(32).fill(0x5e), refused: 25_000, keptEvery: 255, maxPasses: 120 });
    expect(walked.gap, `MEASURED round 251: the junk and walked spans, 64 a shard each, fragmented each other - ${JSON.stringify(walked)}`).toBe(false);
    expect(walked.rows, 'every kept row handed over').toBe(walked.kept);
    expect(walked.passes, 'nothing read twice').toBeLessThanOrEqual(52);
    expect(walked.mostWhileOpen, JSON.stringify(walked)).toBeLessThanOrEqual(16);
  }, 600_000);

  it('R251-WALL-02 (G5-243): a walk held open hands only what its pass read — the carried rows are handed again when it closes', async () => {
    const walked = await wallWalk({ root: new Uint8Array(32).fill(0x5f), refused: 6_000, keptEvery: 1_000_000, keptOnTop: 1_000, maxPasses: 12 });
    expect(walked.mostWhileOpen, `MEASURED round 251: every carried row again on every pass, each verified and opened - ${JSON.stringify(walked)}`).toBeLessThanOrEqual(768);
  }, 600_000);

  it('R252-WALL-04 (G5-244, G1-253): refused bursts between passes (300 before each of 70) over a wall of rows by the lane writer — the junk newest windows join the walked run, and the walk is read whole', async () => {
    const walked = await wallWalk({ root: new Uint8Array(32).fill(0x61), refused: 17_000, keptEvery: 120, burst: 300, burstPasses: 70, maxPasses: 250 });
    expect(walked.gap, `MEASURED round 252: the newest windows split the walked run; at 64 runs the cap cut the walk's frontier - ${JSON.stringify(walked)}`).toBe(false);
    expect(walked.rows, 'every kept row handed over').toBe(walked.kept);
    expect(walked.passes, 'nothing read twice').toBeLessThanOrEqual(80);
  }, 900_000);

  it('R253-WALL-05 (G1-254, G5-246): a wall walked 60 passes deep, then 700 refused before each of 70 passes — more than a pass reads — the walked part of the wall is kept, not walked again', async () => {
    const quiet = await wallWalk({ root: new Uint8Array(32).fill(0x71), refused: 60_000, keptEvery: 120, maxPasses: 400 });
    const burst = await wallWalk({ root: new Uint8Array(32).fill(0x72), refused: 60_000, keptEvery: 120, maxPasses: 400, burst: 700, burstPasses: 70, burstFrom: 60 });
    expect(burst.gap, JSON.stringify({ quiet, burst })).toBe(false);
    expect(burst.rows, 'every kept row handed over').toBe(burst.kept);
    expect(burst.passes, `the walk read a part of the wall again - ${JSON.stringify({ quiet, burst })}`).toBeLessThanOrEqual(quiet.passes + 100);
  }, 900_000);

  it('R253-LAG-06 (G5-241, round 253 I3): a row of ours listed late under a newest window that holds a row of ours is handed the pass after it is listed — the newest window is never carried as walked', async () => {
    const root = new Uint8Array(32).fill(0x73);
    const A: any = await createMessagingIdentity();
    const B: any = await createMessagingIdentity();
    const route = await outgoingRecordShard({ kRoot: root, selfKeyId: keyIdA, peerKeyId: keyIdB, createdAtSec: CREATED });
    const publish = async (seq: number) => {
      const capsule = await createEncryptedConvCapsule(`kept ${seq}`, exportPublicKeyBundle(B.encryptionKeyPair), A, route.bucketKey, {});
      const built = await buildConvPublishWalletMessage({ writePublicKey: route.writePublicKey, writeSecret: route.writeSecret, seq, epoch: route.epoch, capsule, value: CONV_PUBLISH_VALUE });
      return { body: b64(built.body), to: built.to };
    };
    const first = await publish(1);
    const junk = (await publish(1)).body;
    const all = await incomingRecordShards({ kRoot: root, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0 });
    const shards = all.filter((b: any) => addrKey(b.address) === addrKey(first.to)).map((b: any) => ({ ...b, laneGeneration: 18 }));
    const key = addrKey(first.to);
    const txs: any[] = [];
    let lt = 1000n;
    let clock = CREATED;
    const land = (body: string, aborted: boolean, visibleAt = clock) => { lt += 1n; txs.unshift({ lt, now: clock, aborted, body, visibleAt }); };
    const visible = () => txs.filter((t) => t.visibleAt <= clock);
    const fetchImpl = async (url: string) => {
      const u = new URL(url);
      const end = u.searchParams.get('end_lt') == null ? null : BigInt(u.searchParams.get('end_lt')!);
      const start = u.searchParams.get('start_lt') == null ? null : BigInt(u.searchParams.get('start_lt')!);
      const picked = (start === null ? visible() : [...visible()].reverse()).filter((t) => (end === null || t.lt <= end) && (start === null || t.lt >= start)).slice(0, Number(u.searchParams.get('limit') ?? 128));
      return new Response(JSON.stringify({ transactions: picked.map((t) => ({ lt: String(t.lt), now: t.now, description: { aborted: t.aborted },
        in_msg: { source: '0:' + 'ab'.repeat(32), opcode: null, message_content: { body: t.body } } })) }), { status: 200 });
    };
    const reader = createShardAcceptedMessagesReader({ endpoint: 'https://toncenter.invalid/api/v3/', fetch: fetchImpl, opcode: CONV_READ_OPCODES, strict: true,
      requestOptions: { requestSpacingMs: 0, skipIfRateLimited: false, rateLimitRetries: 0, rateLimitKey: 'walls-lag-under-ours' } } as any);
    const lane = createConvReadLane({ readMessagesWithSource: reader });
    const held = new Map<string, number>();
    let passNo = 0;
    const pass = async () => {
      passNo += 1;
      const rows = await lane.readIncoming({ kRoot: root, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0, shards,
        states: new Map([[key, { lastLt: String(visible()[0]?.lt ?? 0n) }]]), knownSeqOf: () => Math.max(0, ...[...held.keys()].map(Number)), nowSec: clock });
      for (const r of rows) if (!held.has(String(r.seq))) held.set(String(r.seq), passNo);
    };
    land(first.body, false);
    clock += 30;
    await pass();
    clock += 60;
    for (let i = 0; i < 5_000; i += 1) land(junk, true);
    clock += 30;
    land((await publish(2)).body, false, clock + 30);
    for (let i = 0; i < 100; i += 1) { land(junk, true); if (i === 50) land((await publish(3)).body, false); }
    await pass();
    clock += 60;
    for (let i = 0; i < 50; i += 1) land(junk, true);
    for (let k = 0; k < 40 && !held.has('2'); k += 1) { land(junk, true); await pass(); clock += 60; }
    expect(held.get('3'), 'seq 3, listed at once, handed by the pass that read it').toBe(2);
    expect(held.get('2'), `seq 2 listed late under a window of ours - ${JSON.stringify([...held])}`).toBe(3);
  }, 300_000);

  it('R251-WALL-03 (G1-250): a forget after every pass that came back short keeps the walk going, and the closing pass hands every row', async () => {
    const walked = await wallWalk({ root: new Uint8Array(32).fill(0x60), refused: 3_000, keptEvery: 127, maxPasses: 40, forgetEachGap: true });
    expect(walked.gap, `MEASURED round 251: the forget dropped the carry, every pass began again — the older rows never read - ${JSON.stringify(walked)}`).toBe(false);
    expect(walked.rows, 'every kept row handed over').toBe(walked.kept);
  }, 600_000);
});
