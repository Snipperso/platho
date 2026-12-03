import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createMessagingIdentity, exportPublicKeyBundle, createEncryptedConvCapsule } from '../web/crypto/platho-crypto.mjs';
import { outgoingRecordShard, incomingRecordShards } from '../web/conv-discovery.mjs';
import { buildConvPublishWalletMessage } from '../web/conv-lane-send.mjs';
import { createConvReadLane } from '../web/conv-lane.mjs';
import { parseCapsulePublishBody, convFrameCommitOfParsed, CONV_READ_OPCODES } from '../web/conv-lane-read.mjs';
import { CONV_PUBLISH_VALUE } from '../web/publish-price.mjs';
import { addrKey } from '../web/shard-discovery.mjs';
import { serializeBoc, parseBocBase64 } from '../web/pwa-contract-transactions.mjs';
import { createShardAcceptedMessagesReader } from '../web/shard-rpc.mjs';


const kRoot = new Uint8Array(32).fill(0x5a);
const keyIdA = new Uint8Array(32).fill(0x11);
const keyIdB = new Uint8Array(32).fill(0x22);
const CREATED = 1_790_000_000;
const EPOCH = Math.floor(CREATED / 86400);
const onWire = (cell: any) => parseBocBase64(Buffer.from(serializeBoc(cell)).toString('base64'));
const b64 = (cell: any) => Buffer.from(serializeBoc(cell)).toString('base64');

async function conversation(root: Uint8Array = kRoot) {
  const A: any = await createMessagingIdentity();
  const B: any = await createMessagingIdentity();
  const bBundle = exportPublicKeyBundle(B.encryptionKeyPair);
  const route = await outgoingRecordShard({ kRoot: root, selfKeyId: keyIdA, peerKeyId: keyIdB, createdAtSec: CREATED });
  const capsuleOf = (text: string) => createEncryptedConvCapsule(text, bBundle, A, route.bucketKey, {});
  const publish = async (seq: number, capsule: any) => {
    const built = await buildConvPublishWalletMessage({ writePublicKey: route.writePublicKey, writeSecret: route.writeSecret, seq, epoch: route.epoch, capsule, value: CONV_PUBLISH_VALUE });
    const cell = onWire(built.body);
    return { cell, body: b64(built.body), to: built.to, commit: await convFrameCommitOfParsed(parseCapsulePublishBody(cell)) };
  };
  const all = await incomingRecordShards({ kRoot: root, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0 });
  return { root, capsuleOf, publish, buckets: (to: string) => all.filter((bucket: any) => addrKey(bucket.address) === addrKey(to)).map((bucket: any) => ({ ...bucket, laneGeneration: 18 })) };
}

describe('C3-4 / G5-236: a row is what the shard ran and kept', () => {
  it('R246-TX-01: the lanes\' reader hands only the messages whose transaction was not aborted, at the transaction\'s moment; one that says nothing throws', async () => {
    const { capsuleOf, publish } = await conversation();
    const one = await publish(1, await capsuleOf('kept'));
    const asked: string[] = [];
    let answer: any = null;
    const fetchImpl = async (url: string) => { asked.push(url); return new Response(JSON.stringify(answer), { status: 200 }); };
    const read = createShardAcceptedMessagesReader({ endpoint: 'https://toncenter.invalid/api/v3/', fetch: fetchImpl, opcode: CONV_READ_OPCODES, strict: true,
      requestOptions: { skipIfRateLimited: false, rateLimitRetries: 0, rateLimitKey: 'r246-tx-01' } } as any);
    const tx = (lt: number, now: number, aborted: any, body: string | null, opcode: string | null = null) => ({
      lt: String(lt), now, description: aborted === undefined ? {} : { aborted },
      in_msg: body === null ? null : { source: '0:' + 'ab'.repeat(32), created_lt: String(lt - 1), created_at: now - 3, opcode, message_content: { body } },
    });
    answer = { transactions: [
      tx(40, CREATED + 9, false, one.body),
      tx(30, CREATED + 6, true, one.body),
      tx(20, CREATED + 4, false, one.body, '0x0000000a'),
      tx(10, CREATED + 2, false, null),
    ] };
    const rows: any = await read('0:' + '22'.repeat(32));
    expect(rows.map((r: any) => [r.createdLt, r.createdAt]), 'MEASURED before: the refused copy listed as a row').toEqual([['40', CREATED + 9]]);
    expect([rows.rawCount, rows.rawOldestLt, rows.rawOldestAt, rows.rawNewestAt], 'the window as asked, its refused transactions included')
      .toEqual([4, '10', CREATED + 2, CREATED + 9]);
    const url = new URL(asked[0]);
    expect([url.pathname.endsWith('/transactions'), url.searchParams.get('account'), url.searchParams.get('sort'), url.searchParams.get('limit')]).toEqual([true, '0:' + '22'.repeat(32), 'desc', '128']);
    await read('0:' + '22'.repeat(32), { endLt: '25' });
    expect(new URL(asked[1]).searchParams.get('end_lt')).toBe('25');
    answer = { transactions: [tx(50, CREATED + 12, undefined, one.body)] };
    await expect(read('0:' + '22'.repeat(32))).rejects.toThrow(/description\.aborted/);
    const failing = createShardAcceptedMessagesReader({ endpoint: 'https://toncenter.invalid/api/v3/', fetch: async () => new Response('', { status: 500 }), strict: true,
      requestOptions: { skipIfRateLimited: false, rateLimitRetries: 0, rateLimitKey: 'r246-tx-01b' } } as any);
    await expect(failing('0:' + '22'.repeat(32))).rejects.toThrow(/HTTP 500/);
  });

  it('R246-TX-02: the same cells stored first under another seq: each seq\'s row at its own transaction — the later seq is never stamped at the earlier one\'s moment', async () => {
    const { capsuleOf, publish, buckets } = await conversation();
    const capsule = await capsuleOf('a removal');
    const pre = await publish(2, capsule);
    const own = await publish(4, capsule);
    expect(pre.commit, 'one frame commit, two seqs: a record names neither').toBe(own.commit);
    const rows = [
      { bodyCell: own.cell, source: null, createdAt: CREATED + 7_860, createdLt: '40' },
      { bodyCell: pre.cell, source: null, createdAt: CREATED, createdLt: '10' },
    ];
    const lane = createConvReadLane({ readMessagesWithSource: async () => rows });
    const read = await lane.readIncoming({ kRoot, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0, shards: buckets(own.to), nowSec: CREATED + 9_000 });
    expect(read.map((e: any) => [e.seq, e.createdAt]).sort(), 'MEASURED round 246 (G5-236): seq 4 stamped at seq 2\'s record, T1+0')
      .toEqual([['2', CREATED], ['4', CREATED + 7_860]]);
    expect(readFileSync('web/conv-lane.mjs', 'utf8')).not.toContain('readRecordPage');
  });

  it('R247-TX-04: a page of refused transactions still says where it ends — the walk up climbs a flood by the lts it was answered, nothing of ours on it', async () => {
    const { capsuleOf, publish, buckets } = await conversation();
    const one = await publish(1, await capsuleOf('kept'));
    const shards = buckets(one.to);
    const key = addrKey(one.to);
    const page = (rows: any[], count: number, oldestLt: bigint, newestLt: bigint) => {
      const out: any = [...rows];
      Object.defineProperty(out, 'rawCount', { value: count });
      Object.defineProperty(out, 'rawOldestLt', { value: String(oldestLt) });
      Object.defineProperty(out, 'rawNewestLt', { value: String(newestLt) });
      return out;
    };
    const asked: any[] = [];
    let flooded = false;
    const lane = createConvReadLane({ readMessagesWithSource: async (_a: string, options: any = {}) => {
      asked.push(options);
      if (!flooded) return page([{ bodyCell: one.cell, source: null, createdAt: CREATED, createdLt: '10' }], 1, 10n, 10n);
      if (options.startLt != null) { const from = BigInt(options.startLt) < 1000n ? 1000n : BigInt(options.startLt); return page([], 128, from, from + 127n); }
      if (options.endLt != null) return page([], 128, BigInt(options.endLt) - 127n, BigInt(options.endLt));
      return page([], 128, 5000n, 5127n);
    } });
    const states = new Map([[key, { lastLt: '10' }]]);
    const read = () => lane.readIncoming({ kRoot, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0, shards, states, knownSeqOf: () => 1 });
    expect((await read()).map((e: any) => e.seq)).toEqual(['1']);
    flooded = true;
    states.set(key, { lastLt: '5127' });
    const gaps: any[] = [];
    asked.length = 0;
    await lane.readIncoming({ kRoot, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0, shards, states, knownSeqOf: () => 1, onShardGap: (_a: string, info: any) => gaps.push(info) });
    expect(asked.map((o) => (o.startLt != null ? `up ${o.startLt}` : o.endLt != null ? `under ${o.endLt}` : 'window')), 'MEASURED round 247 (G5-239): a page of refused transactions said no moment, and the walk began again')
      .toEqual(['window', 'under 4999', 'up 11', 'up 1128', 'up 1256', 'up 1384']);
    expect(gaps.map((g) => g.explored), 'short, where the walk stands').toEqual(['1511']);
    expect(lane.exportMarks()[0][2], 'and it is kept there, the next pass on from it').toBe('1511');
  });

  it('R248-TX-05: through the shipped reader — a flood is walked up once, and every later refused transaction costs the newest window alone', async () => {
    const { capsuleOf, publish, buckets } = await conversation();
    const one = await publish(1, await capsuleOf('kept'));
    const shards = buckets(one.to);
    let clock = CREATED + 60;
    const txs: any[] = [{ lt: 100n, now: CREATED + 10, aborted: false }];
    let asked = 0;
    const fetchImpl = async (url: string) => {
      asked += 1;
      const u = new URL(url);
      const limit = Number(u.searchParams.get('limit'));
      const end = u.searchParams.get('end_lt') == null ? null : BigInt(u.searchParams.get('end_lt')!);
      const start = u.searchParams.get('start_lt') == null ? null : BigInt(u.searchParams.get('start_lt')!);
      const up = u.searchParams.get('sort') === 'asc';
      const rows = txs.filter((t) => t.now <= clock && (end === null || t.lt <= end) && (start === null || t.lt >= start)).sort((a, b) => ((a.lt > b.lt) !== up ? -1 : 1)).slice(0, limit)
        .map((t) => ({ lt: String(t.lt), now: t.now, description: { aborted: t.aborted }, in_msg: { source: '0:' + 'ab'.repeat(32), opcode: null, message_content: { body: one.body } } }));
      return new Response(JSON.stringify({ transactions: rows }), { status: 200 });
    };
    const reader = createShardAcceptedMessagesReader({ endpoint: 'https://toncenter.invalid/api/v3/', fetch: fetchImpl, opcode: CONV_READ_OPCODES, strict: true,
      requestOptions: { requestSpacingMs: 0, skipIfRateLimited: false, rateLimitRetries: 0, rateLimitKey: 'r248-tx-05' } } as any);
    const lane = createConvReadLane({ readMessagesWithSource: reader });
    const states = () => { let top = 0n; for (const t of txs) if (t.now <= clock && t.lt > top) top = t.lt; return new Map([[addrKey(shards[0].address), { lastLt: String(top) }]]); };
    const read = async () => {
      const gaps: any[] = [];
      asked = 0;
      await lane.readIncoming({ kRoot, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0, shards, states: states(), knownSeqOf: () => 1, onShardGap: (a: any) => gaps.push(a) });
      return { pages: asked, gaps: gaps.length };
    };
    await read();
    for (let i = 0; i < 300; i += 1) txs.push({ lt: 1000n + BigInt(i), now: CREATED + 600 + i, aborted: true });
    clock = CREATED + 1000;
    expect(await read(), 'the flood walked up, whole').toEqual({ pages: 3, gaps: 0 });
    expect(lane.exportMarks()[0][2], 'settled through the flood’s newest transaction').toBe('1299');
    txs.push({ lt: 5000n, now: CREATED + 8000, aborted: true });
    clock = CREATED + 8010;
    expect(await read(), 'two hours on, one more refused: the newest window alone').toEqual({ pages: 1, gaps: 0 });
    expect(lane.exportMarks()[0][2], 'settled through it').toBe('5000');
    txs.push({ lt: 5001n, now: CREATED + 8100, aborted: true });
    clock = CREATED + 8110;
    expect(await read(), 'one more refused: the newest window alone').toEqual({ pages: 1, gaps: 0 });
  });

  async function floodWalk({ root, perPass, keptEvery = 0 }: { root: Uint8Array, perPass: number, keptEvery?: number }) {
    const { capsuleOf, publish, buckets } = await conversation(root);
    const one = await publish(1, await capsuleOf('kept'));
    const shards = buckets(one.to);
    const txs: any[] = [{ lt: 100n, now: CREATED + 10, aborted: false, body: one.body }];
    let next = 2;
    let lt = 1000n;
    for (let i = 0; i < 5000; i += 1) {
      txs.push({ lt: lt += 1n, now: CREATED + 600 + Math.floor(i / 10), aborted: true, body: one.body });
      if (keptEvery > 0 && (i + 1) % keptEvery === 0) txs.push({ lt: lt += 1n, now: CREATED + 600 + Math.floor(i / 10), aborted: false, body: (await publish(next++, await capsuleOf('a wall'))).body });
    }
    let clock = CREATED + 1200;
    let tick = 90_000n;
    let asked = 0;
    const fetchImpl = async (url: string) => {
      asked += 1;
      const u = new URL(url);
      const limit = Number(u.searchParams.get('limit'));
      const end = u.searchParams.get('end_lt') == null ? null : BigInt(u.searchParams.get('end_lt')!);
      const start = u.searchParams.get('start_lt') == null ? null : BigInt(u.searchParams.get('start_lt')!);
      const up = u.searchParams.get('sort') === 'asc';
      const rows = txs.filter((t) => t.now <= clock && (end === null || t.lt <= end) && (start === null || t.lt >= start)).sort((x, y) => ((x.lt > y.lt) !== up ? -1 : 1)).slice(0, limit)
        .map((t) => ({ lt: String(t.lt), now: t.now, description: { aborted: t.aborted }, in_msg: { source: '0:' + 'ab'.repeat(32), opcode: null, message_content: { body: t.body } } }));
      return new Response(JSON.stringify({ transactions: rows }), { status: 200 });
    };
    const reader = createShardAcceptedMessagesReader({ endpoint: 'https://toncenter.invalid/api/v3/', fetch: fetchImpl, opcode: CONV_READ_OPCODES, strict: true,
      requestOptions: { requestSpacingMs: 0, skipIfRateLimited: false, rateLimitRetries: 0, rateLimitKey: `r250-walk-${perPass}-${keptEvery}` } } as any);
    const lane = createConvReadLane({ readMessagesWithSource: reader });
    const states = () => { let top = 0n; for (const t of txs) if (t.now <= clock && t.lt > top) top = t.lt; return new Map([[addrKey(shards[0].address), { lastLt: String(top) }]]); };
    const seqs = new Set<string>();
    let closing: any[] = [];
    let passes = 0;
    let pages = 0;
    let gap = true;
    while (gap && passes < 40) {
      clock += 60;
      for (let i = 0; i < perPass; i += 1) txs.push({ lt: tick += 1n, now: clock - 30 + Math.floor((i * 29) / perPass), aborted: true, body: one.body });
      const gaps: any[] = [];
      asked = 0;
      const rows = await lane.readIncoming({ kRoot: root, selfKeyId: keyIdB, peerKeyId: keyIdA, epochNow: EPOCH, windowW: 0, shards, states: states(), knownSeqOf: () => 0, onShardGap: (a: any) => gaps.push(a) });
      for (const r of rows) seqs.add(String(r.seq));
      closing = rows;
      passes += 1;
      pages += asked;
      gap = gaps.length > 0;
    }
    return { passes, pages, rows: seqs.size, kept: next - 1, closing: new Set(closing.map((r: any) => String(r.seq))).size };
  }

  it('R249-TX-06: a cold device walks a flood growing by 50 a pass up once — every page of it read once, the window and the page under it each pass', async () => {
    expect(await floodWalk({ root: new Uint8Array(32).fill(0x5b), perPass: 50 })).toEqual({ passes: 11, pages: 64, rows: 1, kept: 1, closing: 1 });
  }, 120_000);

  it('R250-TX-07: one kept row of the writer on every page of a flood — a walk cut short carries the pages it read, and the lane is read whole', async () => {
    const walked = await floodWalk({ root: new Uint8Array(32).fill(0x5c), perPass: 1, keptEvery: 120 });
    expect(walked.passes, 'MEASURED round 250 (G5-240): never whole — every pass began again at the newest window').toBeLessThan(40);
    expect(walked.rows, 'every kept row handed over').toBe(walked.kept);
    expect(walked.closing, 'the closing pass returns every kept row').toBe(walked.kept);
  }, 180_000);

  it('R246-TX-03: the app hands every room and conversation lane the accepted messages, and asks no records for them', () => {
    const app = readFileSync('web/app.js', 'utf8');
    expect(app).toContain("function laneMessagesReader() {\n  return createShardAcceptedMessagesReader({ opcode: CONV_READ_OPCODES, strict: true });\n}");
    expect(app).toContain('const lane = createGroupReadLane({ readMessagesWithSource: laneMessagesReader() });');
    expect(app).toMatch(/convReadLaneInstance = createConvReadLane\(\{\s*readMessagesWithSource: laneMessagesReader\(\),/);
    expect(app).toMatch(/vaultRouting: convVaultRouting,\s*readMessagesWithSource: laneMessagesReader\(\),/);
    expect(app.match(/readRecordPage:/g), 'no lane is handed a record reader').toBeNull();
    expect(app).toContain('for (const plan of plans) for (const root of plan.rootShards) for (const shard of root.shards) lane.forgetShard(shard.address, { refused: true });');
    expect(app).toContain('for (const bucket of bucketTransient) lane.forgetShard(bucket, { keepCursor: true });');
    expect(app).not.toContain('for (const bucket of bucketBlocked) lane.forgetShard(bucket);');
  });
});
