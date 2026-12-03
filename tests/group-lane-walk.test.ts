import { describe, expect, it } from 'vitest';
import { createGroupRuntime } from '../web/group-runtime.mjs';
import { createGroupReadLane, groupRosterBuckets } from '../web/group-lane-read.mjs';
import { createMemoryGroupRecordStore } from '../web/group-record-store.mjs';
import { groupEpochFromSeconds, groupMemberPublicKey, groupMemberSeed, signGroupJoin, signGroupOwnerSeal } from '../web/crypto/group-lane.mjs';
import { buildGroupPublishMessages } from '../web/group-lane-send.mjs';
import { parseCapsulePublishBody, convFrameCommitOfParsed } from '../web/conv-lane-read.mjs';
import { addrKey } from '../web/shard-discovery.mjs';
import { parseBocBase64, serializeBoc, beginCell } from '../web/pwa-contract-transactions.mjs';
import { groupRosterKeyFor, currentGroupEpoch, createGroupRecord, nextGroupSeq, serializeGroupRecord, parseGroupRecord } from '../web/group-store.mjs';
import { GROUP_KIND, encodeGroupRoster } from '../web/group-protocol.mjs';
import { CUTOVER_EPOCH } from '../web/cutover-epoch.mjs';
import { x25519 } from '../web/vendor/@noble/curves/ed25519.js';
import { ml_kem768 } from '../web/vendor/@noble/post-quantum/ml-kem.js';


const bytes = (fill: number, length = 32) => new Uint8Array(length).fill(fill);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
function identityFor(fill: number) {
  const kem = ml_kem768.keygen(new Uint8Array(64).fill(fill));
  const xSecret = bytes(fill ^ 0x5a);
  return {
    vaultSeed: bytes(fill), wallet: `0:${String(fill).padStart(2, '0').repeat(32).slice(0, 64)}`, keyId: `key-${fill}`, name: `member-${fill}`,
    x25519SecretKey: xSecret, x25519PublicKey: x25519.getPublicKey(xSecret), mlKem768SecretKey: kem.secretKey, mlKem768PublicKey: kem.publicKey,
  };
}

function identityAt(n: number) {
  const seed = new Uint8Array(32);
  new DataView(seed.buffer).setUint32(0, n + 0x10000);
  seed[31] = 0xa5;
  const kem = ml_kem768.keygen(new Uint8Array(64).map((_, j) => seed[j % 32] ^ j));
  const xSecret = seed.map((b, j) => b ^ 0x5a ^ j);
  return {
    vaultSeed: seed, wallet: `0:${n.toString(16).padStart(64, '0')}`, keyId: `key-n${n}`, name: `member-n${n}`,
    x25519SecretKey: xSecret, x25519PublicKey: x25519.getPublicKey(xSecret), mlKem768SecretKey: kem.secretKey, mlKem768PublicKey: kem.publicKey,
  };
}

async function world() {
  const chain = { clock: 1_800_000_000, declined: new Set<string>(), declineNext: new Map<string, number>(), statesCalls: 0, statesFailAt: 0, readsOf: new Map<string, number>(),
    dropTo: new Set<string>() };
  let lt = 1_000_000n;
  const shards = new Map<string, any[]>();
  const send = async (messages: any[]) => {
    for (const m of messages) {
      const record = parseBocBase64(m.payload).refs?.[0];
      await convFrameCommitOfParsed(parseCapsulePublishBody(record));
      const key = addrKey(m.shard);
      if (chain.dropTo.has(key)) continue;
      if (!shards.has(key)) shards.set(key, []);
      lt += 1n;
      shards.get(key)!.unshift({ bodyCell: record, source: null, createdAt: chain.clock, createdLt: String(lt) });
    }
  };
  const readMessagesWithSource = async (address: string, options: any = {}) => {
    chain.readsOf.set(addrKey(address), (chain.readsOf.get(addrKey(address)) ?? 0) + 1);
    if (chain.declined.has(addrKey(address))) throw new Error(`messages: the request for ${address} did not run`);
    const once = chain.declineNext.get(addrKey(address)) ?? 0;
    if (once > 0) { chain.declineNext.set(addrKey(address), once - 1); throw new Error(`messages: the request for ${address} did not run`); }
    const rows = shards.get(addrKey(address)) ?? [];
    if (options?.startLt != null) return rows.filter((r) => BigInt(r.createdLt) >= BigInt(options.startLt)).reverse().slice(0, 128);
    const end = options?.endLt == null ? null : BigInt(options.endLt);
    return (end === null ? rows : rows.filter((r) => BigInt(r.createdLt) <= end)).slice(0, 128);
  };
  const readStates = async (addresses: string[]) => {
    chain.statesCalls += 1;
    if (chain.statesFailAt > 0 && chain.statesCalls === chain.statesFailAt) throw new Error('the state probe did not run');
    const out = new Map();
    for (const a of addresses ?? []) { const s = shards.get(addrKey(a)); if (s?.length) out.set(addrKey(a), { lastLt: s[0].createdLt }); }
    return out;
  };
  const deviceFor = (identity: any, store: any = createMemoryGroupRecordStore(), extra: any = {}) => createGroupRuntime({
    ...extra, store, identity, send,
    vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
    readMessagesWithSource, readStates, lane: createGroupReadLane({ readMessagesWithSource }),
    publishValue: 19_100_000n, now: () => chain.clock,
    random: (n: number) => { const out = new Uint8Array(n); globalThis.crypto.getRandomValues(out); return out; },
  });
  const owner = identityFor(0x71);
  const coadmin = identityFor(0x72);
  const ownerStore = createMemoryGroupRecordStore();
  const A = deviceFor(owner, ownerStore);
  const room = await A.create({ name: 'own rows' });
  const id = hex(room.groupId);
  const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: room.groupId }));
  const candidateOf = async (who: any) => {
    const memberSeed = await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: room.groupId });
    return { groupKey: groupMemberPublicKey(memberSeed), wallet: who.wallet, keyId: who.keyId, name: who.name, x25519PublicKey: who.x25519PublicKey,
      mlKem768PublicKey: who.mlKem768PublicKey, signature: signGroupJoin({ memberSeed, groupId: room.groupId, wallet: who.wallet, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey }) };
  };
  const passes = async (runtime: any, n = 2) => { for (let i = 0; i < n; i += 1) { chain.clock += 12; await runtime.sync({ deliver: async () => true }); } };
  await passes(A, 1);
  await A.ensureSnapshot(id);
  await passes(A);
  const coadminStore = createMemoryGroupRecordStore();
  const H = deviceFor(coadmin, coadminStore);
  await H.adopt(A.secretFor(id), { from: owner.wallet });
  await A.admit(id, [await candidateOf(coadmin)]);
  await A.admit(id, [await candidateOf(identityFor(0x73))]);
  await passes(A);
  await passes(H, 3);
  await A.setAdmins(id, [await keyOf(owner), await keyOf(coadmin)]);
  await passes(A);
  await A.ensureSnapshot(id);
  await passes(A);
  await passes(H, 3);
  const junkCell = parseBocBase64(Buffer.from(serializeBoc(beginCell().uint(0xdeadbeefn, 32, 'op').endCell())).toString('base64'));
  const junk = (address: string, n: number) => {
    const key = addrKey(address);
    if (!shards.has(key)) shards.set(key, []);
    for (let i = 0; i < n; i += 1) { lt += 1n; shards.get(key)!.unshift({ bodyCell: junkCell, source: null, createdAt: chain.clock, createdLt: String(lt) }); }
  };
  const relay = (address: string, entry: any) => {
    const key = addrKey(address);
    if (!shards.has(key)) shards.set(key, []);
    lt += 1n;
    shards.get(key)!.unshift({ ...entry, createdLt: String(lt) });
  };
  return { chain, A, H, id, owner, coadmin, coadminStore, ownerStore, deviceFor, keyOf, passes, shards, junk, candidateOf, send, relay, readMessagesWithSource };
}

async function ownLaneOf(runtime: any, id: string, key: Uint8Array, clock: number) {
  const record = runtime.get(id);
  const head = currentGroupEpoch(record);
  const [bucket] = await groupRosterBuckets({ rosterKey: groupRosterKeyFor(record, head.generation), groupId: record.groupId, generation: head.generation,
    epochs: [groupEpochFromSeconds(clock)], adminPublicKeys: [key], boundary: CUTOVER_EPOCH });
  return addrKey(bucket.address);
}

async function severalParts(w: any) {
  const { chain, A, H, id, coadmin, keyOf, passes, shards, candidateOf } = w;
  const forty: any[] = [];
  for (let i = 0; i < 40; i += 1) forty.push(await candidateOf(identityFor(0x80 + i)));
  await A.admit(id, forty);
  await passes(A);
  chain.clock += 15 * 86_400;
  await passes(A);
  await passes(H);
  const lane = await ownLaneOf(H, id, await keyOf(coadmin), chain.clock);
  const before = shards.get(lane)?.length ?? 0;
  await H.ensureSnapshot(id);
  const parts = (shards.get(lane)?.length ?? 0) - before;
  return { lane, parts };
}

describe('a lane-day walked through parts and walls (R1.3)', () => {
  it('LANE-01 (R1.3, round 263 — G1-274): a part that never comes whole under two thousand refused, the app reopened before every pass — the lane-day is read through', async () => {
    const w = await world();
    const { chain, H, id, coadmin, keyOf, shards, junk, readMessagesWithSource } = w;
    const { lane, parts } = await severalParts(w);
    expect(parts, 'several parts').toBeGreaterThan(1);
    shards.get(lane)!.splice(0, 1);
    junk(lane, 2_000);
    const record = H.get(id);
    const head = currentGroupEpoch(record);
    const rosterKey = groupRosterKeyFor(record, head.generation);
    const day = groupEpochFromSeconds(chain.clock);
    const admin = await keyOf(coadmin);
    let marks: any[] = [];
    let whole = false;
    let taken = 0;
    while (!whole && taken < 12) {
      const roomLane = createGroupReadLane({ readMessagesWithSource });
      roomLane.importMarks(marks);
      await roomLane.readRoster({ rosterKey, groupId: record.groupId, generation: head.generation, epochs: [day], adminPublicKeys: [admin], boundary: CUTOVER_EPOCH,
        knownSeqOf: () => 0, onShardRead: (address: string, info: any) => { if (addrKey(address) === lane && info?.gap === false) whole = true; } });
      marks = roomLane.exportMarks();
      taken += 1;
    }
    expect(whole, `read through (${taken} sessions)`).toBe(true);
    expect(taken, `sessions ${taken}`).toBeLessThanOrEqual(6);
  }, 600_000);
  it('LANE-02 (R1.3, round 265 — G5-272): the rows a reload hands again, the parts of one message — one page from the lowest reads them all', async () => {
    const { chain, A, H, id, coadmin, keyOf, passes, shards, junk, readMessagesWithSource, candidateOf } = await world();
    const many: any[] = [];
    for (let i = 0; i < 120; i += 1) many.push(await candidateOf(identityAt(i)));
    for (let i = 0; i < many.length; i += 60) { await A.admit(id, many.slice(i, i + 60)); await passes(A, 1); }
    chain.clock += 15 * 86_400;
    await passes(A);
    await passes(H);
    const lane = await ownLaneOf(H, id, await keyOf(coadmin), chain.clock);
    const before = shards.get(lane)?.length ?? 0;
    await H.ensureSnapshot(id);
    const parts = (shards.get(lane)?.length ?? 0) - before;
    expect(parts, 'several parts').toBeGreaterThan(3);
    shards.get(lane)!.splice(0, 1);
    junk(lane, 2_000);
    const record = H.get(id);
    const head = currentGroupEpoch(record);
    const rosterKey = groupRosterKeyFor(record, head.generation);
    const day = groupEpochFromSeconds(chain.clock);
    const admin = await keyOf(coadmin);
    const starts: string[] = [];
    const counted = async (address: string, options: any = {}) => { if (addrKey(address) === lane && options?.startLt != null) starts.push(String(options.startLt)); return readMessagesWithSource(address, options); };
    const first = createGroupReadLane({ readMessagesWithSource: counted });
    await first.readRoster({ rosterKey, groupId: record.groupId, generation: head.generation, epochs: [day], adminPublicKeys: [admin], boundary: CUTOVER_EPOCH, knownSeqOf: () => 0 });
    const marks = first.exportMarks();
    const entry = marks.find((m: any) => Array.isArray(m) && Array.isArray(m[4]) && m[4].length > 1);
    expect(entry, 'a walk standing above several rows it handed').toBeTruthy();
    const held = new Set<string>(entry[4].map(String));
    starts.length = 0;
    const again = createGroupReadLane({ readMessagesWithSource: counted });
    again.importMarks(marks);
    await again.readRoster({ rosterKey, groupId: record.groupId, generation: head.generation, epochs: [day], adminPublicKeys: [admin], boundary: CUTOVER_EPOCH, knownSeqOf: () => 0 });
    expect(starts.filter((lt) => held.has(lt)).length, `pages at the held rows (${held.size} held)`).toBe(1);
  }, 600_000);
  it('PARTS-01 (round 256 — G5-250, G1-258): a cold device whose walk ends between two parts of an admission, a later row of the lane in the window, holds every one of the forty', async () => {
    const { A, id, owner, deviceFor, keyOf, passes, shards, junk, candidateOf, chain } = await world();
    chain.clock += 86_400;
    await passes(A);
    const lane = await ownLaneOf(A, id, await keyOf(owner), chain.clock);
    junk(lane, 511 - (shards.get(lane)?.length ?? 0));
    const forty: any[] = [];
    for (let i = 0; i < 40; i += 1) forty.push(await candidateOf(identityFor(0x80 + i)));
    await A.admit(id, forty);
    const parts = (shards.get(lane)?.length ?? 0) - 511;
    expect(parts, 'the admission is a message of several parts').toBeGreaterThan(1);
    junk(lane, 400);
    await A.setName(id, 'renamed after');
    const cold = deviceFor(identityFor(0x7f));
    await cold.adopt(A.secretFor(id), { from: owner.wallet });
    await passes(cold, 6);
    const held = new Set(cold.get(id).members.map((m: any) => hex(m.groupKey)));
    expect(forty.filter((c) => held.has(hex(c.groupKey))).length, 'every one of the forty').toBe(40);
    expect(cold.get(id).name).toBe('renamed after');
  }, 300_000);
});
