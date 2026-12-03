import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createGroupRuntime, GROUP_ROSTER_HORIZON_DAYS } from '../web/group-runtime.mjs';
import { createGroupReadLane } from '../web/group-lane-read.mjs';
import { createMemoryGroupRecordStore } from '../web/group-record-store.mjs';
import { groupEpochFromSeconds, groupMemberPublicKey, groupMemberSeed, signGroupJoin } from '../web/crypto/group-lane.mjs';
import { parseCapsulePublishBody, convFrameCommitOfParsed } from '../web/conv-lane-read.mjs';
import { addrKey } from '../web/shard-discovery.mjs';
import { parseBocBase64 } from '../web/pwa-contract-transactions.mjs';
import {
  advanceGroupWindow, applyGroupRows, createGroupRecord, currentGroupEpoch, groupRecoveryEntry, groupsRecoveryIsStale, groupsRecoverySecret,
  keepEarlierGenerations, keepStoredRosterKeys, serializeGroupRecord, pendingGroupRekeys, keepStoredPointers,
} from '../web/group-store.mjs';
import { GROUP_KIND, parseGroupJoinToken } from '../web/group-protocol.mjs';
import { x25519 } from '../web/vendor/@noble/curves/ed25519.js';
import { ml_kem768 } from '../web/vendor/@noble/post-quantum/ml-kem.js';
import { code, sourceBlock } from './helpers/source';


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

async function twoDevices() {
  const chain = { clock: 1_800_000_000, decline: 0, tag: null as string | null, tagged: {} as Record<string, string[]>, declineOnce: new Set<string>() };
  let lt = 1_000_000n;
  const shards = new Map<string, { rows: any[]; stored: { commit: string; at: number }[] }>();
  const send = async (messages: any[]) => {
    for (const m of messages) {
      const record = parseBocBase64(m.payload).refs?.[0];
      const commit = await convFrameCommitOfParsed(parseCapsulePublishBody(record));
      const key = addrKey(m.shard);
      if (!shards.has(key)) shards.set(key, { rows: [], stored: [] });
      if (chain.tag) (chain.tagged[chain.tag] ??= []).push(key);
      lt += 1n;
      shards.get(key)!.rows.unshift({ bodyCell: record, source: null, createdAt: chain.clock, createdLt: String(lt) });
      shards.get(key)!.stored.push({ commit, at: chain.clock });
    }
  };
  const readMessagesWithSource = async (address: string, options: any = {}) => {
    if (chain.decline > 0) { chain.decline -= 1; throw new Error(`messages: the request for ${address} did not run`); }
    if (chain.declineOnce.delete(addrKey(address))) throw new Error(`messages: the request for ${address} did not run`);
    const rows = shards.get(addrKey(address))?.rows ?? [];
    const end = options?.endLt == null ? null : BigInt(options.endLt);
    return (end === null ? rows : rows.filter((r) => BigInt(r.createdLt) <= end)).slice(0, 128);
  };
  const readRecordPage = async (address: string, fromId: number, maxCount: number) => {
    if (!shards.has(addrKey(address))) return { exists: false, fromId: 0, count: 0, recordCount: 0, rows: [] };
    const stored = shards.get(addrKey(address))!.stored;
    const rows = stored.slice(fromId, fromId + maxCount);
    return { exists: true, fromId, count: rows.length, recordCount: stored.length, rows: rows.map((s) => ({ frameCommit: s.commit, createdAt: s.at })) };
  };
  const readStates = async (addresses: string[]) => {
    const out = new Map();
    for (const a of addresses ?? []) { const s = shards.get(addrKey(a)); if (s?.rows.length) out.set(addrKey(a), { lastLt: s.rows[0].createdLt }); }
    return out;
  };
  const deviceFor = (identity: any, store: any = createMemoryGroupRecordStore(), extra: any = {}) => createGroupRuntime({
    store, identity, send,
    vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
    readMessagesWithSource, readStates, lane: createGroupReadLane({ readMessagesWithSource, readRecordPage, nowSec: () => chain.clock }),
    publishValue: 19_100_000n, now: () => chain.clock,
    random: (n: number) => { const out = new Uint8Array(n); globalThis.crypto.getRandomValues(out); return out; },
    ...extra,
  });
  const owner = identityFor(0x71);
  const A = deviceFor(owner);
  const room = await A.create({ name: 'test room' });
  const id = hex(room.groupId);
  const candidateOf = async (fill: number) => {
    const who = identityFor(fill);
    const memberSeed = await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: room.groupId });
    return { groupKey: groupMemberPublicKey(memberSeed),
      wallet: who.wallet, keyId: who.keyId, name: who.name, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey,
      signature: signGroupJoin({ memberSeed, groupId: room.groupId, wallet: who.wallet, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey }) };
  };
  await A.admit(id, [await candidateOf(0x72)]);
  await A.admit(id, [await candidateOf(0x73)]);
  const passes = async (runtime: any, n = 2) => { for (let i = 0; i < n; i += 1) { chain.clock += 12; await runtime.sync({ deliver: async () => true }); } };
  await passes(A);
  const keyless = () => { const entry: any = { ...groupRecoveryEntry(A.get(id)) }; delete entry.r; return entry; };
  const B = deviceFor(owner);
  return { chain, A, B, id, owner, deviceFor, candidateOf, passes, keyless, entryOfA: () => groupRecoveryEntry(A.get(id)) };
}

const isAdminOn = (runtime: any, id: string, key: Uint8Array) => runtime.get(id).admins.some((a: Uint8Array) => hex(a) === hex(key));
const admits = async (runtime: any, id: string, candidate: any) => {
  try { await runtime.admit(id, [candidate]); return 'admitted'; } catch (error: any) { return error.message; }
};

describe('a room held without its roster key', () => {
  it('GRRK-01: planted from a keyless entry it cannot admit; the keyed entry mends it, and the roster is read from the horizon', async () => {
    const { chain, A, B, id, candidateOf, passes, keyless, entryOfA } = await twoDevices();
    await B.adopt(groupsRecoverySecret(keyless()));
    await passes(B);
    expect(await admits(B, id, await candidateOf(0x74))).toBe('this device holds no roster key for the current generation');
    const entry = entryOfA();
    expect(await B.takeFromBackup(groupsRecoverySecret(entry))).toBe(true);
    expect(B.get(id).rosterCursor, 'read from the horizon').toBe(groupEpochFromSeconds(chain.clock) - GROUP_ROSTER_HORIZON_DAYS);
    await passes(B);
    expect(B.get(id).members.length, 'the roster read: the two admitted and the owner').toBe(A.get(id).members.length);
    expect(await admits(B, id, await candidateOf(0x74))).toBe('admitted');
    expect(await B.takeFromBackup(groupsRecoverySecret(entry)), 'a key held is not taken again').toBe(false);
  });

  it('GRRK-02: an entry of another chain gives no key — a different day key for the same generation, or a generation with no day held', async () => {
    const { B, id, candidateOf, passes, keyless, entryOfA } = await twoDevices();
    await B.adopt(groupsRecoverySecret(keyless()));
    await passes(B);
    const entry = entryOfA();
    expect(await B.takeFromBackup(groupsRecoverySecret({ ...entry, k: 'ab'.repeat(32) })), 'a rival chain').toBe(false);
    expect(await B.takeFromBackup(groupsRecoverySecret({ ...entry, g: 'cd'.repeat(32) })), 'a room not held').toBe(false);
    expect(await B.takeFromBackup(groupsRecoverySecret({ ...entry, r: undefined })), 'no key to give').toBe(false);
    expect(await admits(B, id, await candidateOf(0x74))).toBe('this device holds no roster key for the current generation');
  });

  it('GRRK-03: a removal with a rekey made while the room was keyless is folded once the key is taken — the new generation and its key', async () => {
    const { A, B, id, candidateOf, passes, keyless, entryOfA } = await twoDevices();
    const gen0 = keyless();
    const keyed0 = entryOfA();
    await B.adopt(groupsRecoverySecret(gen0));
    await passes(B);
    await A.remove(id, (await candidateOf(0x73)).groupKey);
    await passes(A);
    await passes(B);
    expect(currentGroupEpoch(B.get(id)).generation, 'keyless: the rekey is never read').toBe(0);
    expect(await B.takeFromBackup(groupsRecoverySecret(keyed0)), 'the entry written before the removal, now with its key').toBe(true);
    await passes(B);
    expect(currentGroupEpoch(B.get(id)).generation, 'the rekey folded').toBe(1);
    expect(await admits(B, id, await candidateOf(0x74))).toBe('admitted');
  });

  it('GRRK-04: an entry of a later generation than the room holds is taken whole, as an admin\'s handover is', async () => {
    const { chain, A, B, id, candidateOf, passes, keyless } = await twoDevices();
    await B.adopt(groupsRecoverySecret(keyless()));
    await passes(B);
    await A.remove(id, (await candidateOf(0x73)).groupKey);
    await passes(A);
    chain.clock += 5 * 86_400;
    await passes(A, 1);
    const later = groupRecoveryEntry(A.get(id));
    expect(later.n).toBe(1);
    expect(await B.takeFromBackup(groupsRecoverySecret(later))).toBe(true);
    await passes(B);
    expect(currentGroupEpoch(B.get(id)).generation).toBe(1);
    expect(await admits(B, id, await candidateOf(0x74))).toBe('admitted');
  });

  it('GRRK-07: a room that reads its own rekey is not moved on by a later backup — its pass folds the removal itself', async () => {
    const { chain, A, id, owner, deviceFor, candidateOf, passes, entryOfA } = await twoDevices();
    const B = deviceFor(owner);
    await B.adopt(groupsRecoverySecret(entryOfA()));
    await passes(B);
    const removed = hex((await candidateOf(0x73)).groupKey);
    await A.remove(id, (await candidateOf(0x73)).groupKey);
    await passes(A);
    await A.admit(id, [await candidateOf(0x75)]);
    await passes(A);
    chain.clock += 5 * 86_400;
    await passes(A, 1);
    const later = entryOfA();
    expect(later.n).toBe(1);
    expect(await B.takeFromBackup(groupsRecoverySecret(later)), 'MEASURED before: true, and the room jumped past the rekey').toBe(false);
    await passes(B, 3);
    const keys = (record: any) => record.members.map((m: any) => hex(m.groupKey)).sort();
    expect(currentGroupEpoch(B.get(id)).generation).toBe(1);
    expect(keys(B.get(id)), 'the removed member gone, the one admitted on the rekey day known').toEqual(keys(A.get(id)));
    expect(keys(B.get(id))).not.toContain(removed);
  }, 60_000);

  it('GRRK-08: a mended room reads its roster from the horizon — members admitted before the entry\'s day are known', async () => {
    const { chain, A, B, id, passes, keyless, entryOfA } = await twoDevices();
    const admittedOn = entryOfA().e;
    chain.clock += 20 * 86_400;
    await passes(A, 2);
    const plantedFrom = keyless();
    expect(plantedFrom.e, 'the keyless entry is of a day after the admissions').toBeGreaterThan(admittedOn);
    await B.adopt(groupsRecoverySecret(plantedFrom));
    B.get(id).rosterCursor = plantedFrom.e;
    await passes(B);
    chain.clock += 10 * 86_400;
    await passes(A, 2);
    expect(await B.takeFromBackup(groupsRecoverySecret(entryOfA()))).toBe(true);
    await passes(B);
    const keys = (record: any) => record.members.map((m: any) => hex(m.groupKey)).sort();
    expect(keys(B.get(id)), 'MEASURED before: the owner alone').toEqual(keys(A.get(id)));
    expect(B.get(id).members.length).toBe(3);
  }, 60_000);

  it('GRRK-09: a room restored on a new device from its backup entry knows the members admitted before the entry\'s day', async () => {
    const { chain, A, id, owner, deviceFor, passes, entryOfA } = await twoDevices();
    chain.clock += 30 * 86_400;
    await passes(A, 1);
    const C = deviceFor(owner);
    await C.adopt(groupsRecoverySecret(entryOfA()));
    await passes(C);
    const keys = (record: any) => record.members.map((m: any) => hex(m.groupKey)).sort();
    expect(keys(C.get(id)), 'MEASURED before (1.5.28 too): the owner alone').toEqual(keys(A.get(id)));
  }, 60_000);

  it('GRRK-10: a restore after a rekey has the whole room, from the new generation\'s entry (its snapshot) and from an earlier one', async () => {
    const { chain, A, id, owner, deviceFor, candidateOf, passes, entryOfA } = await twoDevices();
    const blob = [entryOfA()];
    await A.remove(id, (await candidateOf(0x73)).groupKey);
    await passes(A);
    chain.clock += 5 * 86_400;
    await passes(A, 1);
    await A.ensureSnapshot(id);
    await passes(A, 1);
    const today = groupEpochFromSeconds(chain.clock);
    const mine = [entryOfA()];
    expect(mine[0].n).toBe(1);
    expect(mine[0].s, 'the new generation\'s snapshot rides the entry').toBeTruthy();
    expect(groupsRecoveryIsStale(mine, blob, today), 'the writer\'s own entry alone would rewrite the blob').toBe(true);
    expect(keepEarlierGenerations(mine, blob, A.list(), today), 'an entry with its snapshot is a whole restore point').toEqual(mine);
    const keys = (record: any) => record.members.map((m: any) => hex(m.groupKey)).sort();
    for (const entry of [blob[0], mine[0]]) {
      const C = deviceFor(owner);
      await C.adopt(groupsRecoverySecret(entry));
      await passes(C, 3);
      expect(currentGroupEpoch(C.get(id)).generation, 'walked to the room\'s generation').toBe(1);
      expect(keys(C.get(id)), `the whole room, from generation ${entry.n}`).toEqual(keys(A.get(id)));
    }
    const bare = mine.map((e: any) => { const { s, ...rest } = e; return rest; });
    expect(keepEarlierGenerations(bare, blob, A.list(), today), 'MEASURED before: the blob rewritten to generation 1').toEqual(blob);
    expect(groupsRecoveryIsStale(blob, blob, today)).toBe(false);
    expect(keepEarlierGenerations(bare, blob, A.list(), Number(blob[0].e) + 301), 'due for its refresh').toEqual(bare);
    expect(keepEarlierGenerations(bare, blob, [], today), 'a device that holds no such generation keeps nothing').toEqual(bare);
    const earlier = [{ ...blob[0], s: { ...mine[0].s, e: blob[0].e } }];
    expect(keepEarlierGenerations(earlier, mine, A.list(), today), 'kept').toEqual(mine);
    const coadmins = [{ ...mine[0], s: { ...mine[0].s, a: 'cd'.repeat(32) } }];
    expect(keepEarlierGenerations(earlier, coadmins, A.list(), today), 'kept: any roster under a roster key held').toEqual(coadmins);
    expect(keepEarlierGenerations(earlier, mine, A.list(), Number(mine[0].e) + 301), 'due for its refresh').toEqual(earlier);
    expect(keepEarlierGenerations(earlier, mine, [], today), 'nor by a device that holds no such generation').toEqual(earlier);
  }, 60_000);

  it('GRRK-11: a member removed while away and restored from its backup is told it left; a restore after a re-invite is a member', async () => {
    const { chain, A, id, deviceFor, candidateOf, passes } = await twoDevices();
    const member = identityFor(0x72);
    const W = deviceFor(member);
    await W.adopt(A.secretFor(id));
    await passes(W);
    const entry = groupRecoveryEntry(W.get(id));
    chain.clock += 86_400;
    await passes(A, 1);
    await A.remove(id, (await candidateOf(0x72)).groupKey);
    await passes(A);
    chain.clock += 10 * 86_400;
    await passes(A, 1);
    const N = deviceFor(member);
    await N.adopt(groupsRecoverySecret(entry));
    await passes(N, 3);
    expect(N.get(id).leftAt, 'MEASURED before: a writable room nobody read').toBeTruthy();
    await expect(N.say(id, 'hello')).rejects.toThrow();
    await A.ensureSnapshot(id);
    await passes(A);
    const R = deviceFor(member);
    await R.adopt(A.secretFor(id));
    await A.admit(id, [await candidateOf(0x72)]);
    await passes(A);
    await passes(R, 3);
    const N2 = deviceFor(member);
    await N2.adopt(groupsRecoverySecret(groupRecoveryEntry(R.get(id))));
    await passes(N2, 3);
    expect(N2.get(id).leftAt ?? null, 're-invited after the removal: a member').toBeFalsy();
  }, 60_000);

  it('GRRK-12: a member removed and re-invited the same day is a member on a restore from the rejoin\'s entry; the entry from before is a past membership', async () => {
    const { A, id, deviceFor, candidateOf, passes } = await twoDevices();
    const member = identityFor(0x72);
    const W = deviceFor(member);
    await W.adopt(A.secretFor(id));
    await passes(W);
    const before = groupRecoveryEntry(W.get(id));
    await A.remove(id, (await candidateOf(0x72)).groupKey);
    await passes(A);
    await passes(W);
    const R = deviceFor(member);
    await R.adopt(A.secretFor(id));
    await A.admit(id, [await candidateOf(0x72)]);
    await passes(A);
    await passes(R, 3);
    const rejoin = groupRecoveryEntry(R.get(id));
    expect(Number(rejoin.n), 'the rejoin\'s entry is of the generation the removal began').toBeGreaterThan(Number(before.n));
    const N = deviceFor(member);
    await N.adopt(groupsRecoverySecret(rejoin));
    await passes(N, 3);
    expect(N.get(id).leftAt ?? null, 'MEASURED before: "left" — the removal and the re-admission read at once').toBeFalsy();
    const P = deviceFor(member);
    await P.adopt(groupsRecoverySecret(before));
    await passes(P, 3);
    expect(P.get(id).leftAt, 'the generation it was removed from, read as it stands').toBeTruthy();
  }, 90_000);

  it('GRRK-13: a restore several rekeys behind reaches the room\'s generation in one sync', async () => {
    const { chain, A, id, owner, deviceFor, candidateOf, passes, entryOfA } = await twoDevices();
    await A.admit(id, [await candidateOf(0x74)]);
    await A.admit(id, [await candidateOf(0x75)]);
    await passes(A);
    const kept = entryOfA();
    for (const fill of [0x73, 0x74, 0x75]) {
      chain.clock += 3 * 86_400;
      await passes(A, 1);
      await A.remove(id, (await candidateOf(fill)).groupKey);
      await passes(A);
    }
    expect(currentGroupEpoch(A.get(id)).generation).toBe(3);
    const N = deviceFor(owner);
    await N.adopt(groupsRecoverySecret(kept));
    chain.clock += 12;
    await N.sync({ deliver: async () => true });
    expect(currentGroupEpoch(N.get(id)).generation, 'MEASURED before: generation 1 after one sync, a pass a minute').toBe(3);
  }, 90_000);

  it('GRRK-14: past the unread budget a superseded generation\'s days go first, the live days before its rekey stay', async () => {
    const base = 20_400;
    const day = (epoch: number, generation: number) => ({ epoch: base + epoch, generation, key: new Uint8Array(32).fill(generation + 1), read: false });
    const record: any = { groupId: new Uint8Array(32).fill(9), epochs: [
      ...Array.from({ length: 40 }, (_, d) => day(d, 0)),
      ...Array.from({ length: 18 }, (_, d) => day(22 + d, 1)),
    ] };
    const next = await advanceGroupWindow(record, (base + 39) * 86_400 + 100, { windowDays: 3, keepUnread: 30 });
    const held = (generation: number) => next.epochs.filter((e: any) => e.generation === generation).map((e: any) => e.epoch - base);
    for (const live of [13, 17, 21, 22, 23]) expect(held(0), `generation 0, day ${live}: MEASURED before, dropped`).toContain(live);
    for (const dead of [25, 30, 35]) expect(held(0), `generation 0, day ${dead}: nobody writes it`).not.toContain(dead);
    expect(held(1)).toEqual(Array.from({ length: 18 }, (_, d) => 22 + d));
  });

  it('GRRK-15: a restore whose first roster read is declined still delivers every day it missed', async () => {
    const { chain, A, id, owner, deviceFor, passes, entryOfA } = await twoDevices();
    const W = deviceFor(identityFor(0x72));
    await W.adopt(A.secretFor(id));
    await passes(W);
    const entry = entryOfA();
    const said: string[] = [];
    for (let d = 1; d <= 6; d += 1) {
      chain.clock += 86_400;
      const text = `day ${d}`;
      await passes(W, 1);
      await W.say(id, text);
      said.push(text);
      await passes(W, 1);
      await passes(A, 1);
    }
    const N = deviceFor(owner);
    await N.adopt(groupsRecoverySecret(entry));
    const handed = new Set<string>();
    const deliver = async (pass: any) => { for (const m of pass.messages ?? []) if (m.payload?.text) handed.add(m.payload.text); return true; };
    chain.decline = 1;
    for (let i = 0; i < 8; i += 1) { chain.clock += 12; await N.sync({ deliver }); }
    expect(said.filter((text) => !handed.has(text)), 'MEASURED before: three days of the member\'s messages, for good').toEqual([]);
  }, 90_000);

  it('GRRK-16: a key\'s standing is its latest row, whatever order the folds brought them in — a member, and this device', async () => {
    const groupId = new Uint8Array(32).fill(0x31);
    const keyOf = async (fill: number) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: new Uint8Array(32).fill(fill), groupId }));
    const [admin, self, other] = [await keyOf(0x71), await keyOf(0x72), await keyOf(0x75)];
    const pair = identityFor(0x5d);
    const member = (groupKey: Uint8Array) => ({ groupKey, wallet: `0:${hex(groupKey)}`, keyId: null, name: null, x25519PublicKey: pair.x25519PublicKey, mlKem768PublicKey: pair.mlKem768PublicKey });
    const base = () => createGroupRecord({
      founding: { groupId, key: new Uint8Array(32).fill(1), epoch: 20_400, generation: 0 },
      self, members: [member(admin), member(self), member(other)], admins: [admin], owner: admin, openedAt: 1_700,
    });
    let seq = 0;
    const row = (kind: number, payload: any, at: number) => ({ kind, senderGroupKey: admin, payload: { ...payload, sentAt: at }, createdAt: at, epoch: 20_400, seq: (seq += 1), generation: 0, roster: true });
    const admit = (key: Uint8Array, at: number) => row(GROUP_KIND.ADMIT, { members: [member(key)] }, at);
    const remove = (key: Uint8Array, at: number) => row(GROUP_KIND.REMOVE, { groupKey: key, generation: 0, envelope: new Uint8Array(12) }, at);
    const fold = (record: any, ...calls: any[][]) => calls.reduce((held, rows) => applyGroupRows(held, rows).record, record);
    const seated = (record: any, key: Uint8Array) => record.members.some((m: any) => hex(m.groupKey) === hex(key));
    const rows = [remove(other, 2_000), admit(other, 3_000), remove(other, 4_000)];
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1]]) {
      const record = fold(base(), [rows[order[0]]], [rows[order[1]], rows[order[2]]]);
      expect(seated(record, other), `order ${order}: MEASURED before, an earlier ADMIT folded after the later REMOVE seated them`).toBe(false);
    }
    for (const calls of [[[remove(self, 2_000)], [admit(self, 3_000)]], [[admit(self, 3_100)], [remove(self, 2_100)]]]) {
      const record = fold(base(), ...calls);
      expect(record.leftAt ?? null, 'MEASURED before: "left" — the re-admission folded apart from the removal').toBeNull();
      expect(seated(record, self)).toBe(true);
    }
    const left = fold(base(), [admit(self, 3_200)], [remove(self, 3_300)]);
    expect(left.leftAt).toBeTruthy();
    expect(left.leftUnsettled, 'read again until a clean roster read').toBe(true);
    expect(code(readFileSync('web/group-runtime.mjs', 'utf8'))).toContain('if (found.leftAt && found.leftUnsettled !== true && now() - Number(found.leftAt) > GROUP_LEFT_READ_S && !ownLeaveUnlanded(found)) return [];');
  });

  it('GRRK-17: a rekey taken over a declined roster read keeps the old generation\'s days to read — a member admitted there is known', async () => {
    const { chain, A, id, owner, deviceFor, candidateOf, passes, entryOfA } = await twoDevices();
    const entry = entryOfA();
    chain.clock += 86_400;
    await passes(A, 1);
    chain.tag = 'd0';
    await A.admit(id, [await candidateOf(0x76)]);
    chain.tag = null;
    await passes(A);
    chain.clock += 2 * 86_400;
    await passes(A, 1);
    await A.remove(id, (await candidateOf(0x73)).groupKey);
    await passes(A);
    chain.clock += 86_400;
    await passes(A, 1);
    const N = deviceFor(owner);
    await N.adopt(groupsRecoverySecret(entry));
    for (const address of chain.tagged.d0 ?? []) chain.declineOnce.add(address);
    for (let i = 0; i < 6; i += 1) { chain.clock += 12; await N.sync({ deliver: async () => true }); }
    const keys = (record: any) => record.members.map((m: any) => hex(m.groupKey)).sort();
    expect(currentGroupEpoch(N.get(id)).generation).toBe(1);
    expect(keys(N.get(id)), 'MEASURED before: the member admitted on d0 unknown for good').toEqual(keys(A.get(id)));
    expect(N.get(id).previousRoster ?? null, 'read clean since: nothing left behind').toBeNull();
  }, 90_000);

  it('GRRK-18: a room behind its roster is not written to until a pass reads it up to today', async () => {
    const { chain, A, id, passes } = await twoDevices();
    chain.clock += 86_400;
    await expect(A.say(id, 'into which generation?'), 'MEASURED before: sent into whatever generation the device last knew').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await passes(A, 1);
    await expect(A.say(id, 'now')).resolves.toBeTruthy();
    const app = readFileSync('web/app.js', 'utf8');
    const send = code(sourceBlock(app, 'async function sendGroupMessageFromComposer(thread, text) {'));
    expect(send.indexOf('await syncGroupsForSend().catch(() => {});')).toBeLessThan(send.indexOf('const sent = await runtime.say(groupId, text, { replyTo, onSealed: stampEcho });'));
    expect(send).toContain("error?.code === 'GROUP_ROOM_BEHIND' ? t('group.roomCatchingUp')");
  }, 60_000);

  it('GRRK-19: a restore knows the member a co-admin let in, though the owner demoted the co-admin before the restore read either lane', async () => {
    const { chain, A, id, owner, deviceFor, candidateOf, passes, entryOfA } = await twoDevices();
    const entry = entryOfA();
    const C = deviceFor(identityFor(0x73));
    await C.adopt(A.secretFor(id));
    await passes(C);
    const coKey = (await candidateOf(0x73)).groupKey;
    const guest = await candidateOf(0x76);
    await A.setAdmins(id, [A.get(id).self, coKey]);
    await passes(A);
    await passes(C);
    expect(await admits(C, id, guest)).toBe('admitted');
    await passes(C);
    await passes(A);
    await A.setAdmins(id, [A.get(id).self]);
    await passes(A);
    const keys = (record: any) => record.members.map((m: any) => hex(m.groupKey)).sort();
    expect(keys(A.get(id))).toContain(hex(guest.groupKey));
    const N = deviceFor(owner);
    await N.adopt(groupsRecoverySecret(entry));
    for (let i = 0; i < 4; i += 1) { chain.clock += 12; await N.sync({ deliver: async () => true }); }
    expect(keys(N.get(id)), 'MEASURED before: the co-admin appointed and demoted in one read, their lane never read').toEqual(keys(A.get(id)));
    expect(N.get(id).admins.map(hex)).toEqual(A.get(id).admins.map(hex));
  }, 90_000);

  it('GRRK-20: a newcomer whose invite points at a snapshot that never landed writes from the next day on — the roster read from the horizon', async () => {
    const { chain, A, id, deviceFor, candidateOf, passes } = await twoDevices();
    const secret = A.secretFor(id);
    expect(secret.snapshot ?? null, 'no snapshot taken: no roster row of the owner\'s on its day').toBeNull();
    const N = deviceFor(identityFor(0x72));
    await N.adopt({ ...secret, snapshot: { epoch: Number(secret.epoch), generation: Number(secret.generation), admin: hex(A.get(id).self), seq: 99, parts: 1 } });
    await passes(N, 1);
    expect(N.get(id).snapshotApplied, 'the pointer\'s day is today: it may still land').toBe(false);
    chain.clock += 86_400;
    await passes(N, 2);
    expect(N.get(id).snapshotApplied, 'MEASURED before: never, every read unclean').toBe(true);
    expect(N.get(id).awaitingBase === true || Array.isArray(N.get(id).baseAt), 'a base, or awaiting one: the first roster of the owner\'s word it reads [R2.1, round 302 — G1-355]').toBe(true);
    const keys = (record: any) => record.members.map((m: any) => hex(m.groupKey)).sort();
    expect(keys(N.get(id)), 'the room, from the horizon — the founder, seated by no row, as the invite\'s inviter').toEqual(keys(A.get(id)));
    await expect(N.say(id, 'from the next day on'), 'MEASURED before: GROUP_ROOM_BEHIND for good').resolves.toBeTruthy();
    void candidateOf;
  }, 60_000);

  it('GRRK-21: a co-admin\'s removal made before its device read the demotion is taken back there — the member stays in the room\'s generation and is read', async () => {
    const { chain, A, id, deviceFor, candidateOf, passes } = await twoDevices();
    await A.ensureSnapshot(id);
    const C = deviceFor(identityFor(0x73));
    await C.adopt(A.secretFor(id));
    await passes(C);
    const coKey = (await candidateOf(0x73)).groupKey;
    await A.setAdmins(id, [A.get(id).self, coKey]);
    await passes(A);
    await passes(C);
    await A.setAdmins(id, [A.get(id).self]);
    chain.clock += 5;
    await C.remove(id, (await candidateOf(0x72)).groupKey);
    await passes(A);
    await passes(C, 3);
    const keys = (record: any) => record.members.map((m: any) => hex(m.groupKey)).sort();
    expect(currentGroupEpoch(C.get(id)).generation, 'MEASURED before: 1, a generation of its own').toBe(currentGroupEpoch(A.get(id)).generation);
    expect(keys(C.get(id)), 'MEASURED before: the removal kept in its list').toEqual(keys(A.get(id)));
    expect(isAdminOn(C, id, coKey)).toBe(false);
    await C.say(id, 'still here');
    chain.clock += 12;
    const heard = (await A.sync({ deliver: async () => true })).flatMap((entry: any) => entry.messages ?? []).map((m: any) => m.payload?.text);
    expect(heard, 'read by the owner').toContain('still here');
  }, 90_000);

  it('GRRK-22: an invitee\'s answer read while the room is behind is admitted once a pass has caught the room up', async () => {
    const { chain, A, id, deviceFor, passes } = await twoDevices();
    const guest = identityFor(0x77);
    const invite = A.secretFor(id);
    await A.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: invite.generation, epoch: invite.epoch });
    const P = deviceFor(guest);
    await P.adopt(invite);
    chain.clock += 86_400;
    const token = parseGroupJoinToken(P.joinTokenFor(id))!;
    await A.noteCandidate(id, token);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === hex(token.groupKey)), 'parked: no write while behind').toBe(false);
    await passes(A, 1);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === hex(token.groupKey)), 'MEASURED before: parked for good, read by nobody').toBe(true);
    expect((A.get(id).candidates ?? []).some((c: any) => hex(c.groupKey) === hex(token.groupKey)), 'and no longer waiting').toBe(false);
  }, 60_000);

  it('GRRK-23: a device that left a room its wallet was let back into on another device takes the room from the backup', async () => {
    const { A, id, deviceFor, candidateOf, passes } = await twoDevices();
    const member = identityFor(0x72);
    const W = deviceFor(member);
    await W.adopt(A.secretFor(id));
    await passes(W);
    await A.remove(id, (await candidateOf(0x72)).groupKey);
    await passes(A);
    await passes(W);
    expect(W.get(id).leftAt).toBeTruthy();
    const P = deviceFor(member);
    await P.adopt(A.secretFor(id));
    await A.admit(id, [await candidateOf(0x72)]);
    await passes(A);
    await passes(P, 3);
    const entry = groupRecoveryEntry(P.get(id))!;
    expect(await W.takeFromBackup(groupsRecoverySecret(entry)), 'MEASURED before: refused — "left" for good, the blob written in turns').toBe(true);
    await passes(W, 3);
    expect(W.get(id).leftAt ?? null).toBeNull();
    expect(currentGroupEpoch(W.get(id)).generation).toBe(currentGroupEpoch(A.get(id)).generation);
  }, 90_000);

  it('GRRK-24: a removal written before its writer read a co-admin\'s admission is taken by nobody — its writer makes it again with the newcomer on it, every device follows, nothing is owed', async () => {
    const { A, id, deviceFor, candidateOf, passes } = await twoDevices();
    await A.ensureSnapshot(id);
    const C = deviceFor(identityFor(0x73));
    await C.adopt(A.secretFor(id));
    await passes(C);
    const coKey = (await candidateOf(0x73)).groupKey;
    await A.setAdmins(id, [A.get(id).self, coKey]);
    await passes(A);
    await passes(C);
    const newcomer = await candidateOf(0x76);
    expect(await admits(C, id, newcomer)).toBe('admitted');
    const N = deviceFor(identityFor(0x76));
    await N.adopt(C.secretFor(id));
    await C.noteAccessSent(id, newcomer.groupKey);
    await passes(N);
    const victimKey = (await candidateOf(0x72)).groupKey;
    await A.remove(id, victimKey);
    await passes(A, 3);
    await passes(C, 2);
    await passes(N, 3);
    const genOf = (R: any) => currentGroupEpoch(R.get(id)).generation;
    const keyOf = (R: any) => hex(currentGroupEpoch(R.get(id)).key);
    expect([genOf(A), genOf(C), genOf(N)], 'MEASURED round 179: the newcomer left on the old key, the room\'s writes read by the removed member').toEqual([1, 1, 1]);
    expect(keyOf(C)).toBe(keyOf(A));
    expect(keyOf(N)).toBe(keyOf(A));
    expect(Number(A.get(id).recutTries?.[hex(victimKey)] ?? 0), 'the owner\'s change made again').toBeGreaterThan(0);
    expect(C.accessOwed().filter((o: any) => o.groupKeyHex === hex(newcomer.groupKey)), 'MEASURED round 179: a handover paid by the device that let them in').toEqual([]);
    const coWallet = identityFor(0x73).wallet;
    await N.adopt({ ...C.secretFor(id, { admitted: true }), generation: 2, key: 'ab'.repeat(32), chain: [] }, { from: coWallet });
    expect(genOf(N)).toBe(1);
    await N.say(id, 'in at last');
    const heard = (await A.sync({ deliver: async () => true })).flatMap((entry: any) => entry.messages ?? []).map((m: any) => m.payload?.text);
    expect(heard).toContain('in at last');
  }, 120_000);

  it('GRRK-25: a co-admin\'s key change that leaves the owner out is taken by nobody — the owner is told and pays nothing; its removal of that co-admin brings every member to one key the co-admin does not hold', async () => {
    const { A, id, deviceFor, candidateOf, passes } = await twoDevices();
    await A.ensureSnapshot(id);
    const cStore = createMemoryGroupRecordStore();
    const C = deviceFor(identityFor(0x73), cStore);
    await C.adopt(A.secretFor(id));
    await passes(C);
    const W = deviceFor(identityFor(0x72));
    await W.adopt(A.secretFor(id));
    await passes(W);
    const coKey = (await candidateOf(0x73)).groupKey;
    await A.setAdmins(id, [A.get(id).self, coKey]);
    await A.admit(id, [await candidateOf(0x76)]);
    await passes(A);
    await passes(C);
    await passes(W);
    const ownerHex = hex(A.get(id).self);
    const held = C.get(id);
    await cStore.put(id, JSON.parse(JSON.stringify(serializeGroupRecord({
      ...held, owner: null, admins: [coKey], members: held.members.filter((m: any) => hex(m.groupKey) !== ownerHex),
    }))));
    await C.load();
    await C.remove(id, (await candidateOf(0x76)).groupKey);
    await passes(C);
    await passes(W, 2);
    const genOf = (R: any) => currentGroupEpoch(R.get(id)).generation;
    expect(genOf(W), 'MEASURED before: the members moved to the co-admin\'s key, the owner left behind').toBe(0);
    const ownRemovals = () => A.get(id).controlRows.filter((s: any) => s.kind === GROUP_KIND.REMOVE && s.sender === hex(A.get(id).self)).length;
    const before = ownRemovals();
    await passes(A, 2);
    expect(genOf(A)).toBe(0);
    expect(A.get(id).keyChangeRefused, 'told whose change the room refused').toMatchObject({ by: hex(coKey), generation: 1 });
    expect(ownRemovals(), 'nothing paid without a press').toBe(before);
    await A.remove(id, coKey);
    await passes(A, 2);
    await passes(W, 3);
    expect(genOf(A)).toBe(1);
    expect(genOf(W)).toBe(1);
    expect(hex(currentGroupEpoch(W.get(id)).key)).toBe(hex(currentGroupEpoch(A.get(id)).key));
    expect(hex(currentGroupEpoch(C.get(id)).key), 'the co-admin holds a key nobody else reads').not.toBe(hex(currentGroupEpoch(A.get(id)).key));
    await A.say(id, 'one key again');
    const heard = (await W.sync({ deliver: async () => true })).flatMap((entry: any) => entry.messages ?? []).map((m: any) => m.payload?.text);
    expect(heard).toContain('one key again');
  }, 120_000);

  it('GRRK-28: any admin removes — the owner and every member take the co-admin\'s new key, the owner pressing nothing', async () => {
    const { A, id, deviceFor, candidateOf, passes } = await twoDevices();
    await A.ensureSnapshot(id);
    const C = deviceFor(identityFor(0x73));
    await C.adopt(A.secretFor(id));
    await passes(C);
    const W = deviceFor(identityFor(0x72));
    await W.adopt(A.secretFor(id));
    await passes(W);
    const coKey = (await candidateOf(0x73)).groupKey;
    await A.setAdmins(id, [A.get(id).self, coKey]);
    await A.admit(id, [await candidateOf(0x76)]);
    await passes(A);
    await passes(C);
    await passes(W);
    const ownRemovals = () => A.get(id).controlRows.filter((s: any) => s.kind === GROUP_KIND.REMOVE && s.sender === hex(A.get(id).self)).length;
    const before = ownRemovals();
    await C.remove(id, (await candidateOf(0x76)).groupKey);
    await passes(C);
    await passes(A, 2);
    await passes(W, 2);
    const genOf = (R: any) => currentGroupEpoch(R.get(id)).generation;
    expect([genOf(C), genOf(A), genOf(W)]).toEqual([1, 1, 1]);
    expect(hex(currentGroupEpoch(A.get(id)).key)).toBe(hex(currentGroupEpoch(C.get(id)).key));
    expect(hex(currentGroupEpoch(W.get(id)).key)).toBe(hex(currentGroupEpoch(C.get(id)).key));
    expect(A.get(id).keyChangeRefused ?? null).toBeNull();
    expect(ownRemovals(), 'the owner pays nothing').toBe(before);
    await C.say(id, 'from the co-admin');
    const heard = (await A.sync({ deliver: async () => true })).flatMap((entry: any) => entry.messages ?? []).map((m: any) => m.payload?.text);
    expect(heard).toContain('from the co-admin');
  }, 120_000);

  it('GRRK-29: after a co-admin\'s key change a member restores from their own backup — the entry names the admins, the restore reads them and takes the key', async () => {
    const { chain, A, id, deviceFor, candidateOf, passes } = await twoDevices();
    await A.ensureSnapshot(id);
    const C = deviceFor(identityFor(0x73));
    await C.adopt(A.secretFor(id));
    await passes(C);
    const member = identityFor(0x72);
    const W = deviceFor(member);
    await W.adopt(A.secretFor(id));
    await passes(W);
    const coKey = (await candidateOf(0x73)).groupKey;
    await A.setAdmins(id, [A.get(id).self, coKey]);
    await A.admit(id, [await candidateOf(0x76)]);
    await passes(A);
    await passes(C);
    await passes(W);
    await C.remove(id, (await candidateOf(0x76)).groupKey);
    await passes(C);
    await passes(W, 2);
    expect(currentGroupEpoch(W.get(id)).generation).toBe(1);
    const entry: any = groupRecoveryEntry(W.get(id));
    expect([entry.n, entry.s?.a], 'the owner\'s roster of the generation before the co-admin\'s key change').toEqual([0, hex(A.get(id).self)]);
    const R = deviceFor(member);
    await R.adopt(groupsRecoverySecret(entry));
    await passes(R, 3);
    expect(currentGroupEpoch(R.get(id)).generation, 'MEASURED round 181: the restore read the owner\'s lanes only, and heard nothing').toBe(1);
    expect(hex(currentGroupEpoch(R.get(id)).key)).toBe(hex(currentGroupEpoch(C.get(id)).key));
    const ownerSeat = R.get(id).members.find((m: any) => hex(m.groupKey) === hex(A.get(id).self));
    expect(ownerSeat?.wallet).toBe(identityFor(0x71).wallet);
    expect(hex(ownerSeat?.x25519PublicKey ?? new Uint8Array())).toBe(hex(identityFor(0x71).x25519PublicKey));
    await C.say(id, 'after the change');
    const heard = (await R.sync({ deliver: async () => true })).flatMap((e: any) => e.messages ?? []).map((m: any) => m.payload?.text);
    expect(heard).toContain('after the change');
    expect(entry.h, 'not while the base is young').toBeUndefined();
    const saved = chain.clock;
    chain.clock += 220 * 86_400;
    await passes(W, 1);
    const aged: any = groupRecoveryEntry({ ...W.get(id), agreedBase: undefined });
    expect(aged.n).toBe(0);
    expect(aged.h?.n).toBe(1);
    chain.clock += 150 * 86_400;
    const R2 = deviceFor(member);
    await R2.adopt(groupsRecoverySecret(aged));
    expect(currentGroupEpoch(R2.get(id)).generation).toBe(1);
    chain.clock = saved;
  }, 120_000);

  it('GRRK-30: a full room lets nobody in and says so — nothing paid, and the person waits at the door', async () => {
    const { A, id, deviceFor, candidateOf } = await twoDevices();
    const held = A.get(id);
    const padding = Array.from({ length: 1024 - held.members.length }, (_, i) => {
      const k = new Uint8Array(32); k[0] = 0xee; k[1] = i >> 8; k[2] = i & 255;
      return { groupKey: k, wallet: null, keyId: null, name: null, x25519PublicKey: null, mlKem768PublicKey: null };
    });
    const store = createMemoryGroupRecordStore();
    await store.put(id, JSON.parse(JSON.stringify(serializeGroupRecord({ ...held, members: [...held.members, ...padding] }))));
    const D = deviceFor(identityFor(0x71), store);
    await D.load();
    expect(D.get(id).members.length).toBe(1024);
    const rowsBefore = D.get(id).controlRows.length;
    const pendingBefore = (D.get(id).pendingControl ?? []).length;
    const guest = await candidateOf(0x79);
    let code: string | null = null;
    try { await D.admit(id, [guest]); } catch (error: any) { code = error.code ?? error.message; }
    expect(code, 'MEASURED round 181: nobody let in, nothing said').toBe('GROUP_ROOM_FULL');
    expect(D.get(id).controlRows.length).toBe(rowsBefore);
    expect((D.get(id).pendingControl ?? []).length, 'nothing written, nothing paid').toBe(pendingBefore);
    const invite = D.secretFor(id);
    const who = identityFor(0x79);
    await D.noteInvite(id, { wallet: who.wallet, keyId: who.keyId, name: who.name, generation: invite.generation, epoch: invite.epoch });
    await D.noteCandidate(id, guest);
    expect((D.get(id).candidates ?? []).some((c: any) => hex(c.groupKey) === hex(guest.groupKey))).toBe(true);
    expect(D.get(id).members.some((m: any) => hex(m.groupKey) === hex(guest.groupKey))).toBe(false);
    const app = readFileSync('web/app.js', 'utf8');
    expect(sourceBlock(app, 'function groupWriteRefusalText(')).toContain("error?.code === 'GROUP_ROOM_FULL') return t('group.roomFull')");
    expect(sourceBlock(app, 'async function openGroupInvitePicker(')).toMatch(/>= GROUP_MEMBERS_MAX\) \{\s*await openActionDialog\(\{ title: t\('group\.inviteTitle'\), hint: t\('group\.roomFullNoInvite'\)/);
    expect(sourceBlock(app, 'async function openGroupInvitePicker(')).toContain('const seatsLeft = Math.max(0, GROUP_MEMBERS_MAX - (roomNow?.members?.length ?? 0) - invitesOut);');
    expect(sourceBlock(app, 'async function openGroupInvitePicker(')).toContain("Number(invite.at ?? 0) > chainNowSec() - 7 * 86_400");
  }, 60_000);

  it('GRRK-32: a paid request at a full room waits marked paid — the chain is not asked again at every look', async () => {
    const { A, id, deviceFor, candidateOf } = await twoDevices();
    const held = A.get(id);
    const padding = Array.from({ length: 1024 - held.members.length }, (_, i) => {
      const k = new Uint8Array(32); k[0] = 0xee; k[1] = i >> 8; k[2] = i & 255;
      return { groupKey: k, wallet: null, keyId: null, name: null, x25519PublicKey: null, mlKem768PublicKey: null };
    });
    const store = createMemoryGroupRecordStore();
    await store.put(id, JSON.parse(JSON.stringify(serializeGroupRecord({ ...held, entryFee: '1000000000', members: [...held.members, ...padding] }))));
    let asked = 0;
    const D = deviceFor(identityFor(0x71), store, { readEntryPayment: async () => { asked += 1; return { paid: true }; } });
    await D.load();
    const stranger = await candidateOf(0x7a);
    await D.noteCandidate(id, stranger);
    expect(asked).toBe(1);
    expect((D.get(id).candidates ?? []).find((c: any) => hex(c.groupKey) === hex(stranger.groupKey))?.paid).toBe(true);
    for (let i = 0; i < 3; i += 1) await D.noteCandidate(id, stranger);
    expect(asked, 'MEASURED round 183: four uncached reads a waiter at every opening of the members card').toBe(1);
    expect(D.get(id).members.some((m: any) => hex(m.groupKey) === hex(stranger.groupKey))).toBe(false);
  }, 60_000);

  it('GRRK-33: a room seated past the roster\'s wall before the room had a size still removes — the price leaves the roster out', async () => {
    const { A, id, deviceFor } = await twoDevices();
    const held = A.get(id);
    const x = new Uint8Array(32).fill(9);
    const k = new Uint8Array(1184).fill(9);
    const padding = Array.from({ length: 1700 - held.members.length }, (_, i) => {
      const g = new Uint8Array(32); g[0] = 0xee; g[1] = i >> 8; g[2] = i & 255;
      return { groupKey: g, wallet: `0:${hex(g)}`, keyId: null, name: null, x25519PublicKey: x, mlKem768PublicKey: k };
    });
    const store = createMemoryGroupRecordStore();
    await store.put(id, JSON.parse(JSON.stringify(serializeGroupRecord({ ...held, members: [...held.members, ...padding] }))));
    const D = deviceFor(identityFor(0x71), store);
    await D.load();
    const victim = held.members.find((m: any) => hex(m.groupKey) !== hex(held.self)).groupKey;
    let plan: any = null;
    expect(() => { plan = D.plan(id, victim); }, 'MEASURED round 183: the dialog threw at 1,700, and Remove did nothing').not.toThrow();
    expect(plan.snapshotCapsules).toBeNull();
    expect(plan.capsules).toBeTruthy();
    const app = readFileSync('web/app.js', 'utf8');
    expect(sourceBlock(app, 'async function removeGroupMember(')).toContain('const roster = plan.snapshotCapsules');
  }, 60_000);

  it('GRRK-34: a leave the owner\'s device writes down says so in its row — no device dates it, the leaver\'s own included', async () => {
    const { A, id, deviceFor, passes } = await twoDevices();
    const W = deviceFor(identityFor(0x72));
    await W.adopt(A.secretFor(id));
    await passes(W);
    await W.leave(id);
    await passes(W);
    await passes(A);
    const wKey = W.get(id).self;
    expect(Object.keys(A.get(id).leaving ?? {})).toContain(hex(wKey));
    await A.ackLeaves(id);
    await passes(A, 2);
    await passes(W, 2);
    const down = A.get(id).controlRows.find((s: any) => s.kind === GROUP_KIND.REMOVE);
    expect(down?.payload?.leave, 'MEASURED round 184: told apart by its envelope, which a kept row loses').toBe(true);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === hex(wKey))).toBe(false);
    expect(A.get(id).removals?.[hex(wKey)]).toBeUndefined();
    expect(W.get(id).removedAt ?? null).toBeNull();
  }, 90_000);

  it('GRRK-35: an owner restored after a co-admin began the generation and was demoted walks from its own roster of the generation before — the room whole, its admins and its price', async () => {
    const { A, id, deviceFor, candidateOf, passes } = await twoDevices();
    await A.ensureSnapshot(id);
    const C = deviceFor(identityFor(0x73));
    await C.adopt(A.secretFor(id));
    await passes(C);
    const W = deviceFor(identityFor(0x72));
    await W.adopt(A.secretFor(id));
    await passes(W);
    const coKey = (await candidateOf(0x73)).groupKey;
    await A.setAdmins(id, [A.get(id).self, coKey]);
    await A.admit(id, [await candidateOf(0x76)]);
    await passes(A);
    await passes(C);
    await passes(W);
    await A.setEntryFee(id, '1000000000');
    await passes(A);
    await C.remove(id, (await candidateOf(0x76)).groupKey);
    await passes(C);
    await passes(A, 2);
    await passes(W, 2);
    await A.setAdmins(id, [A.get(id).self]);
    await passes(A, 2);
    const entry: any = groupRecoveryEntry(A.get(id));
    expect(entry.n, 'MEASURED rounds 185-189: the head generation, read from what the backup said of its admins').toBe(0);
    expect(entry.s?.a).toBe(hex(A.get(id).self));
    const rStore = createMemoryGroupRecordStore();
    const R = deviceFor(identityFor(0x71), rStore);
    await R.adopt(groupsRecoverySecret(entry));
    expect(R.get(id).rosterUnread ?? false).toBe(false);
    await passes(R, 3);
    expect(currentGroupEpoch(R.get(id)).generation).toBe(1);
    expect(hex(currentGroupEpoch(R.get(id)).key)).toBe(hex(currentGroupEpoch(A.get(id)).key));
    expect(R.get(id).members.map((m: any) => hex(m.groupKey)).sort()).toEqual(A.get(id).members.map((m: any) => hex(m.groupKey)).sort());
    expect(R.get(id).admins.map(hex)).toEqual([hex(A.get(id).self)]);
    expect(R.get(id).entryFee).toBe('1000000000');
    expect((groupRecoveryEntry(R.get(id)) as any)?.n).toBe(0);
    await rStore.put(id, JSON.parse(JSON.stringify(serializeGroupRecord({ ...R.get(id), rosterUnread: true }))));
    await R.load();
    for (const press of [() => R.ensureSnapshot(id), () => R.remove(id, W.get(id).self)]) {
      let refused: string | null = null;
      try { await press(); } catch (error: any) { refused = error.code ?? error.message; }
      expect(refused).toBe('GROUP_ROOM_BEHIND');
    }
  }, 120_000);

  it('GRRK-36: a key change signed before midnight and landed after a device\'s first pass of the new day is read all the same', async () => {
    const { chain, A, id, deviceFor, candidateOf, passes } = await twoDevices();
    await A.ensureSnapshot(id);
    const W = deviceFor(identityFor(0x72));
    await W.adopt(A.secretFor(id));
    await passes(W);
    const day = groupEpochFromSeconds(chain.clock);
    const midnight = (day + 1) * 86_400;
    chain.clock = midnight + 5;
    await W.sync({ deliver: async () => true });
    expect(W.get(id).rosterCursor).toBe(day + 1);
    chain.clock = midnight - 30;
    await passes(A, 1);
    await A.remove(id, (await candidateOf(0x73)).groupKey);
    chain.clock = midnight + 60;
    await passes(A, 2);
    await passes(W, 2);
    expect(currentGroupEpoch(W.get(id)).generation, 'MEASURED round 190: the owner alone on the new key (in production 1.5.28)').toBe(currentGroupEpoch(A.get(id)).generation);
    expect(hex(currentGroupEpoch(W.get(id)).key)).toBe(hex(currentGroupEpoch(A.get(id)).key));
  }, 90_000);

  it('GRRK-26: an invite is spent once its person is let in by another admin — their old token does not let them in again after a removal', async () => {
    const { A, id, deviceFor, candidateOf, passes } = await twoDevices();
    await A.ensureSnapshot(id);
    const C = deviceFor(identityFor(0x73));
    await C.adopt(A.secretFor(id));
    await passes(C);
    const coKey = (await candidateOf(0x73)).groupKey;
    await A.setAdmins(id, [A.get(id).self, coKey]);
    await passes(A);
    await passes(C);
    const guest = identityFor(0x78);
    const invite = A.secretFor(id);
    await A.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: invite.generation, epoch: invite.epoch });
    const P = deviceFor(guest);
    await P.adopt(invite);
    const token = parseGroupJoinToken(P.joinTokenFor(id))!;
    expect(await admits(C, id, token)).toBe('admitted');
    await passes(C);
    await C.remove(id, token.groupKey);
    await passes(C);
    await passes(A, 2);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === hex(token.groupKey))).toBe(false);
    await A.noteCandidate(id, token);
    await passes(A, 2);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === hex(token.groupKey)), 'MEASURED before: let in again by the invite still pending here').toBe(false);
  }, 90_000);

  it('GRRK-27: a member who left and was let back in on the wallet\'s other app — the app that saw the leave takes the room from the backup', async () => {
    const { chain, A, id, deviceFor, passes } = await twoDevices();
    const member = identityFor(0x72);
    const W = deviceFor(member);
    await W.adopt(A.secretFor(id));
    await passes(W);
    await W.leave(id);
    await passes(W);
    await passes(A);
    expect(W.get(id).leftAt).toBeTruthy();
    chain.clock += 60;
    const P = deviceFor(member);
    const invite = A.secretFor(id);
    await A.noteInvite(id, { wallet: member.wallet, keyId: member.keyId, name: member.name, generation: invite.generation, epoch: invite.epoch });
    await P.adopt(invite);
    await A.noteCandidate(id, parseGroupJoinToken(P.joinTokenFor(id))!);
    await passes(A);
    await passes(P, 3);
    expect(P.get(id).leftAt ?? null).toBeNull();
    const entry = groupRecoveryEntry(P.get(id))!;
    expect(await W.takeFromBackup(groupsRecoverySecret(entry)), 'MEASURED before: refused — "left" for good on this app').toBe(true);
    await passes(W, 3);
    expect(W.get(id).leftAt ?? null, 'and the leave from before the rejoin does not take it out again').toBeNull();
    await expect(W.say(id, 'back on this app too')).resolves.toBeTruthy();
  }, 90_000);

  it('GRRK-37: a leave a key change closed is written again by the app opened past the quarter of an hour — after the pass that took the change', async () => {
    const { chain, A, id, deviceFor, candidateOf, passes } = await twoDevices();
    const member = identityFor(0x72);
    const M = deviceFor(member);
    await M.adopt(A.secretFor(id));
    await passes(M);
    await passes(A);
    await A.remove(id, (await candidateOf(0x73)).groupKey, { cutReading: true });
    chain.clock += 5;
    await M.leave(id);
    expect(M.get(id).leaveSent?.generation).toBe(0);
    await passes(A);
    const self = hex(M.get(id).self);
    const seatedOnA = () => A.get(id).members.some((m: any) => hex(m.groupKey) === self);
    expect(currentGroupEpoch(A.get(id)).generation).toBe(1);
    expect(seatedOnA(), 'kept late on the owner\'s device: seated, no leave waiting').toBe(true);
    expect(A.get(id).leaving?.[self] ?? null).toBeNull();
    chain.clock += 20 * 60;
    await passes(M, 1);
    expect(currentGroupEpoch(M.get(id)).generation, 'MEASURED round 220: the left room not read past the quarter of an hour — the change never taken, the leave lost').toBe(1);
    expect(M.get(id).leaveSent?.generation, 'written again into the head generation').toBe(1);
    await passes(A);
    expect(A.get(id).leaving?.[self] ?? null, 'waiting on the owner\'s device').not.toBeNull();
    await A.ackLeaves(id);
    await passes(A);
    expect(seatedOnA(), 'written down: out').toBe(false);
  }, 120_000);

  it('GRRK-38: a leave pressed while a key change ordered at midnight waits is written again when the app comes back past the quarter of an hour', async () => {
    const { chain, A, id, deviceFor, candidateOf, passes } = await twoDevices();
    await A.admit(id, [await candidateOf(0x74)]);
    await A.admit(id, [await candidateOf(0x75)]);
    const coKey = (await candidateOf(0x72)).groupKey;
    await A.setAdmins(id, [A.get(id).self, coKey]);
    await passes(A);
    const C = deviceFor(identityFor(0x72), createMemoryGroupRecordStore(), { now: () => chain.clock + 600 });
    await C.adopt(A.secretFor(id));
    await passes(C);
    const M = deviceFor(identityFor(0x74));
    await M.adopt(A.secretFor(id));
    await passes(M);
    expect(isAdminOn(C, id, coKey)).toBe(true);
    const midnight = (Math.floor(chain.clock / 86_400) + 1) * 86_400;
    chain.clock = midnight - 560;
    await passes(C, 1);
    await C.remove(id, (await candidateOf(0x75)).groupKey, { cutReading: true });
    chain.clock = midnight + 30;
    await passes(M, 1);
    await M.leave(id);
    await passes(M, 1);
    const self = hex(M.get(id).self);
    expect(currentGroupEpoch(M.get(id)).generation, 'the change waits').toBe(0);
    expect(M.get(id).leaving?.[self] ?? null, 'its own leave waits here').not.toBeNull();
    chain.clock = midnight + 1_530;
    await passes(M, 1);
    expect(M.get(id).leaveSent?.generation, 'MEASURED round 221: its own leave waiting here was taken for landed — the room not read again, the leave lost for good').toBe(1);
    await passes(A);
    await A.ackLeaves(id);
    await passes(A);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === self), 'written down: out').toBe(false);
  }, 120_000);

  it('GRRK-39: a lost leave is written again by the wallet\'s other app opened an hour on — in the pass after the one that took the change', async () => {
    const { chain, A, id, deviceFor, candidateOf, passes } = await twoDevices();
    const member = identityFor(0x72);
    const M = deviceFor(member);
    await M.adopt(A.secretFor(id));
    await passes(M);
    const XS = deviceFor(member);
    await XS.adopt(A.secretFor(id));
    await passes(XS);
    await passes(A);
    await A.remove(id, (await candidateOf(0x73)).groupKey, { cutReading: true });
    chain.clock += 5;
    await M.leave(id);
    await passes(A);
    chain.clock += 3_600;
    await passes(XS, 1);
    expect(currentGroupEpoch(XS.get(id)).generation).toBe(1);
    expect(XS.get(id).leaveSent?.generation, 'MEASURED round 221: the pass that took the change wrote nothing, and none followed — the leave lost').toBe(1);
    await passes(A);
    await A.ackLeaves(id);
    await passes(A);
    const self = hex(XS.get(id).self);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === self), 'written down: out').toBe(false);
  }, 120_000);

  it('GRRK-40: the wallet\'s other app that takes the key change reads the new generation before it writes a leave again — the person let back in stays in', async () => {
    const { chain, A, id, deviceFor, candidateOf, passes } = await twoDevices();
    const member = identityFor(0x72);
    const M = deviceFor(member);
    await M.adopt(A.secretFor(id));
    await passes(M);
    const XS = deviceFor(member);
    await XS.adopt(A.secretFor(id));
    await passes(XS);
    await passes(A);
    await A.remove(id, (await candidateOf(0x73)).groupKey, { cutReading: true });
    chain.clock += 5;
    await M.leave(id);
    await passes(M);
    await passes(A);
    await A.ackLeaves(id);
    await passes(A);
    const self = hex(M.get(id).self);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === self), 'written down').toBe(false);
    await A.admit(id, [await candidateOf(0x72)]);
    await passes(A);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === self), 'let in again').toBe(true);
    chain.clock += 3_600;
    chain.tag = 'xs';
    await passes(XS, 1);
    chain.tag = null;
    expect(currentGroupEpoch(XS.get(id)).generation).toBe(1);
    expect(chain.tagged.xs ?? [], 'MEASURED round 220: written again in the pass that took the change, before its rows — out again on every device').toEqual([]);
    await passes(A);
    await A.ackLeaves(id);
    await passes(A);
    expect(A.get(id).members.some((m: any) => hex(m.groupKey) === self), 'still in').toBe(true);
  }, 120_000);

  it('GRRK-05: a keyless entry of this device does not replace a stored entry that carries the key', () => {
    const keyed = { g: 'aa'.repeat(32), k: '11'.repeat(32), e: 5, n: 0, a: '22'.repeat(32), r: '33'.repeat(32) };
    const mineKeyless = { g: 'AA'.repeat(32), k: '44'.repeat(32), e: 9, n: 0, a: '22'.repeat(32) };
    const mineKeyed = { ...mineKeyless, r: '55'.repeat(32) };
    const other = { g: 'bb'.repeat(32), k: '66'.repeat(32), e: 9, n: 0 };
    const pointer = { g: 'aa'.repeat(32), f: '77'.repeat(32) };
    expect(keepStoredRosterKeys([mineKeyless, other], [keyed])).toEqual([keyed, other]);
    expect(keepStoredRosterKeys([mineKeyed], [keyed]), 'a key of its own is its own').toEqual([mineKeyed]);
    expect(keepStoredRosterKeys([mineKeyless], [{ ...keyed, r: undefined }]), 'nothing to keep').toEqual([mineKeyless]);
    expect(keepStoredRosterKeys([pointer], [keyed]), 'a public pointer is not a private entry').toEqual([pointer]);
  });

  it('GRRK-06: the app mends held rooms on both restore paths, and the backup writer keeps a stored key', () => {
    const app = readFileSync('web/app.js', 'utf8');
    const restore = sourceBlock(app, 'async function restoreGroupsFromRecoveryIfFresh(ledger = undefined) {');
    expect(restore).toMatch(/if \(held\.has\(String\(entry\.g\)\.toLowerCase\(\)\)\) \{[\s\S]*?if \(entry\.r && await runtime\.takeFromBackup\(groupsRecoverySecret\(entry\)\)\.catch\(\(\) => false\)\) planted \+= 1;\s*continue;\s*\}/);
    expect(restore).toContain('if (planted > 0) { await syncGroupsFromChain(); renderThreads(); }');
    const plant = sourceBlock(app, 'async function plantStoredPrivateGroups(runtime) {');
    expect(plant).toMatch(/if \(held\.has\(String\(entry\.g\)\.toLowerCase\(\)\)\) \{[\s\S]*?if \(entry\.r && await runtime\.takeFromBackup\(groupsRecoverySecret\(entry\)\)\.catch\(\(\) => false\)\) planted \+= 1;\s*continue;\s*\}/);
    expect(sourceBlock(app, 'async function backupGroupsIfNeeded(')).toMatch(/const entries = keepStoredPointers\(keepEarlierGenerations\(keepStoredRosterKeys\(\[[\s\S]*?\], stored\), stored, groupRuntimeInstance\?\.list\(\) \?\? \[\], today\), stored, today\);/);
    const take = sourceBlock(readFileSync('web/group-runtime.mjs', 'utf8'), '    async takeFromBackup(secret) {');
    expect(take.indexOf('groupRosterKeyFor(before, generation)')).toBeGreaterThan(0);
    expect(take.indexOf('groupRosterKeyFor(before, generation)')).toBeLessThan(take.indexOf('return locked(groupIdHex'));
  });
});

describe('a pointer an app does not hand (round 316 — G5-385)', () => {
  it('GRRK-316: the stored pointer of the same generation and roster key stands, with its calm day and reads; another generation or key, not', () => {
    const s = { e: 20000, q: 2, p: 1, a: 'ab'.repeat(32), c: 20300, v: { ['cd'.repeat(32)]: [20001, 3] } };
    const stored = [{ g: 'ef'.repeat(28), k: '01'.repeat(32), e: 20590, n: 1, r: '23'.repeat(32), s }];
    const fresh = { g: 'EF'.repeat(28), k: '01'.repeat(32), e: 20600, n: 1, r: '23'.repeat(32), o: 'ab'.repeat(32), m: ['ab'.repeat(32)], f: '5' };
    const [kept]: any = keepStoredPointers([fresh], stored);
    expect(kept.s, 'the stored pointer stands').toEqual(s);
    expect([kept.e, kept.o, kept.m, kept.f], 'the fresh day, the anchors not at the top').toEqual([20600, undefined, undefined, undefined]);
    expect(kept.h, 'the head: this entry and its anchors').toEqual({ k: fresh.k, e: 20600, n: 1, r: fresh.r, o: fresh.o, m: fresh.m, f: '5' });
    const [other]: any = keepStoredPointers([{ ...fresh, n: 2 }], stored);
    expect(other.s, 'another generation: none').toBeUndefined();
    const [rekeyed]: any = keepStoredPointers([{ ...fresh, r: '45'.repeat(32) }], stored);
    expect(rekeyed.s, 'another roster key: none').toBeUndefined();
    const [live]: any = keepStoredPointers([fresh], stored, 20300 + 359);
    expect(live.s, 'within 359 days of its calm day: kept').toEqual(s);
    const [dead]: any = keepStoredPointers([fresh], stored, 20300 + 360);
    expect([dead.s, dead.h, dead.m], 'past it: the anchors alone').toEqual([undefined, undefined, fresh.m]);
    expect(groupsRecoveryIsStale([dead], stored, 20300 + 360), 'the blob written once for it').toBe(true);
    expect(groupsRecoveryIsStale([dead], [dead], 20300 + 361), 'and not again').toBe(false);
    const own = { ...fresh, s: { e: 20500, q: 1, p: 1, a: 'ab'.repeat(32) } };
    expect((keepStoredPointers([own], stored) as any)[0].s, 'a pointer it hands is its own').toEqual(own.s);
  });
});
