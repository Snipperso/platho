import { describe, expect, it } from 'vitest';
import { createGroupRuntime } from '../web/group-runtime.mjs';
import { createGroupReadLane } from '../web/group-lane-read.mjs';
import { createMemoryGroupRecordStore } from '../web/group-record-store.mjs';
import {
  groupMemberPublicKey, groupMemberSeed, signGroupJoin, isRootedGroupId, verifyGroupRoot, signGroupOwnerLink, signGroupFounding, createGroupFounding,
} from '../web/crypto/group-lane.mjs';
import { parseCapsulePublishBody, convFrameCommitOfParsed } from '../web/conv-lane-read.mjs';
import { addrKey } from '../web/shard-discovery.mjs';
import { parseBocBase64 } from '../web/pwa-contract-transactions.mjs';
import { groupRosterAsOf, createGroupRecord, foldGroupRows, groupRecoveryEntry, groupsRecoverySecret, groupRootKeys, groupOwnerKey, groupsRecoveryIsStale, GROUP_CONTROL_LOG_MAX, currentGroupEpoch, groupMember, applyGroupRows, isGroupAdmin } from '../web/group-store.mjs';
import {
  GROUP_KIND, encodeGroupInviteToken, parseGroupInviteToken, groupRootBytes, groupRootOfFounding, groupRootIn,
} from '../web/group-protocol.mjs';
import { x25519 } from '../web/vendor/@noble/curves/ed25519.js';
import { ml_kem768 } from '../web/vendor/@noble/post-quantum/ml-kem.js';


const bytes = (fill: number, length = 32) => new Uint8Array(length).fill(fill);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));
function identityFor(fill: number) {
  const kem = ml_kem768.keygen(new Uint8Array(64).fill(fill));
  const xSecret = bytes(fill ^ 0x5a);
  return {
    vaultSeed: bytes(fill), wallet: `0:${String(fill).padStart(2, '0').repeat(32).slice(0, 64)}`, keyId: `key-${fill}`, name: `member-${fill}`,
    x25519SecretKey: xSecret, x25519PublicKey: x25519.getPublicKey(xSecret), mlKem768SecretKey: kem.secretKey, mlKem768PublicKey: kem.publicKey,
  };
}

async function world() {
  const chain = { clock: 1_800_000_000 };
  let lt = 1_000_000n;
  const shards = new Map<string, { rows: any[]; stored: { commit: string; at: number }[] }>();
  const send = async (messages: any[]) => {
    for (const m of messages) {
      const record = parseBocBase64(m.payload).refs?.[0];
      const commit = await convFrameCommitOfParsed(parseCapsulePublishBody(record));
      const key = addrKey(m.shard);
      if (!shards.has(key)) shards.set(key, { rows: [], stored: [] });
      lt += 1n;
      shards.get(key)!.rows.unshift({ bodyCell: record, source: null, createdAt: chain.clock, createdLt: String(lt) });
      shards.get(key)!.stored.push({ commit, at: chain.clock });
    }
  };
  const readMessagesWithSource = async (address: string, options: any = {}) => {
    if ((chain as any).decline === true) throw new Error('declined');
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
    if ((chain as any).throwStates === true) throw new Error('states dropped');
    const during = (chain as any).onStates;
    if (typeof during === 'function') { (chain as any).onStates = null; await during(); }
    const out = new Map();
    for (const a of addresses ?? []) { const s = shards.get(addrKey(a)); if (s?.rows.length) out.set(addrKey(a), { lastLt: s.rows[0].createdLt }); }
    return out;
  };
  const deviceFor = (identity: any, store: any = createMemoryGroupRecordStore()) => createGroupRuntime({
    store, identity, send,
    vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
    readMessagesWithSource, readStates, lane: createGroupReadLane({ readMessagesWithSource, readRecordPage, nowSec: () => chain.clock }),
    publishValue: 19_100_000n, now: () => chain.clock,
    random: (n: number) => { const out = new Uint8Array(n); globalThis.crypto.getRandomValues(out); return out; },
  });
  const owner = identityFor(0x71);
  const A = deviceFor(owner);
  const room = await A.create({ name: 'rooted' });
  const id = hex(room.groupId);
  const candidateOf = async (fill: number) => {
    const who = identityFor(fill);
    const memberSeed = await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: room.groupId });
    return { groupKey: groupMemberPublicKey(memberSeed),
      wallet: who.wallet, keyId: who.keyId, name: who.name, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey,
      signature: signGroupJoin({ memberSeed, groupId: room.groupId, wallet: who.wallet, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey }) };
  };
  const passes = async (runtime: any, n = 2) => { for (let i = 0; i < n; i += 1) { chain.clock += 12; await runtime.sync({ deliver: async () => true }); } };
  const wStore = createMemoryGroupRecordStore();
  const W = deviceFor(identityFor(0x72), wStore);
  const H = deviceFor(identityFor(0x74));
  await passes(A, 1);
  await A.ensureSnapshot(id);
  await passes(A);
  await W.adopt(A.secretFor(id));
  await H.adopt(A.secretFor(id));
  const wKey = (await candidateOf(0x72)).groupKey;
  const hKey = (await candidateOf(0x74)).groupKey;
  await A.admit(id, [await candidateOf(0x72), await candidateOf(0x74)]);
  await passes(A);
  await A.setAdmins(id, [room.self, wKey]);
  await passes(A);
  await passes(W, 3);
  await passes(H, 3);
  return { chain, A, W, H, id, room, owner, wKey, hKey, deviceFor, candidateOf, passes, wStore };
}

const link = (seed: Uint8Array, groupId: Uint8Array, index: number, nextKey: Uint8Array) => [hex(nextKey), hex(signGroupOwnerLink({ memberSeed: seed, groupId, index, nextKey }))];

describe('the owner\'s root (R10)', () => {
  it('ROOT-01 (R10.1, R10.3): a room is made rooted — its id the mark and its founding\'s hash, the founder its first owner; every card carries the chain', async () => {
    const { A, id, room } = await world();
    expect(isRootedGroupId(room.groupId), 'the mark').toBe(true);
    const record = A.get(id);
    const keys = await verifyGroupRoot({ groupId: record.groupId, founding: groupRootBytes(record.root), links: groupRootBytes(record.root)!.links });
    expect(keys?.map(hex), 'the founder the first owner').toEqual([hex(record.self)]);
    const secret = parseGroupInviteToken(encodeGroupInviteToken(A.secretFor(id)))!;
    expect(secret.root, 'the card carries the chain').toEqual(record.root);
    expect(Object.keys(secret), 'and no admins word').not.toContain('adminsWord');
  }, 60_000);

  it('ROOT-02 (R10.2): the newcomer\'s owner is its chain\'s — not its card\'s, its snapshot\'s or any roster\'s; its admins its inviter\'s word, as in a legacy room', async () => {
    const { A, W, id, room, wKey, hKey, deviceFor } = await world();
    expect(A.get(id).admins.map(hex).sort(), 'the owner named the co-admin').toEqual([hex(room.self), hex(wKey)].sort());
    const card = W.secretFor(id);
    const N = deviceFor(identityFor(0x7a));
    const adopted = await N.adopt(card);
    expect(hex(adopted.owner), 'the chain\'s owner').toBe(hex(room.self));
    expect(adopted.admins.map(hex), 'its inviter seated an admin, as in a legacy room').toContain(hex(wKey));
    const fake = { kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: wKey, generation: 0, epoch: Number(card.epoch), seq: 99, parts: 1, createdAt: 1_800_000_500,
      sentAt: 1_800_000_500, payload: { members: adopted.members, admins: [wKey, hKey], owner: wKey, sentAt: 1_800_000_500, asOf: {} } };
    const folded = foldGroupRows(adopted, [fake]).record;
    expect(hex(groupOwnerKey(folded)!), 'no roster makes the room another\'s').toBe(hex(room.self));
    expect(hex(groupOwnerKey(foldGroupRows({ ...adopted, owner: hKey }, []).record)!), 'the chain\'s').toBe(hex(room.self));
    const bare = { ...createGroupRecord({ founding: { groupId: room.groupId, key: bytes(0x05), epoch: 20_833, generation: 0 }, self: hKey, members: [], admins: [hKey], owner: hKey, openedAt: 1 }),
      root: adopted.root };
    const rename = { kind: GROUP_KIND.PROFILE, roster: true, senderGroupKey: hKey, generation: 0, epoch: 20_833, seq: 1, parts: 1, createdAt: 1_800_000_600, sentAt: 1_800_000_600,
      payload: { name: 'x', sentAt: 1_800_000_600 } };
    const rebuilt = foldGroupRows(bare, [rename]).record;
    expect(hex(groupOwnerKey(rebuilt)!), 'the chain\'s').toBe(hex(room.self));
    expect(rebuilt.admins.map(hex), 'and an admin').toContain(hex(room.self));
  }, 120_000);

  it('ROOT-03 (R10.1, R10.3): a card of a rooted room without a chain that checks is refused — none, one cut from another founding, one whose link forges an owner', async () => {
    const { A, id, room, hKey, deviceFor } = await world();
    const card = A.secretFor(id);
    const N = deviceFor(identityFor(0x7c));
    await expect(N.adopt({ ...card, root: null }), 'no chain').rejects.toThrow(/chain/);
    const other = await createGroupFounding({ entropy: bytes(0x44), createdAtSec: 1_800_000_000 });
    const foreign = groupRootOfFounding(signGroupFounding({ foundingSeed: other.foundingSeed, groupId: room.groupId, founderKey: hKey }));
    await expect(N.adopt({ ...card, root: foreign }), 'another founding: its key is not the id\'s').rejects.toThrow(/chain/);
    await expect(N.adopt({ ...card, root: { ...card.root, f: hex(hKey) } }), 'its founding naming another founder').rejects.toThrow(/chain/);
    await expect(N.adopt({ ...card, root: { ...card.root, l: [link(bytes(0x02), room.groupId, 1, hKey)] } }), 'a link the owner never signed').rejects.toThrow(/chain/);
    expect(N.get(id) ?? null, 'nothing planted').toBeNull();
  }, 120_000);

  it('ROOT-04 (R10.2): the owner hands the room on with its link — every device\'s chain grows by it; a handover row without one is no row', async () => {
    const { A, W, H, id, room, wKey, passes } = await world();
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(W, 3);
    await passes(H, 3);
    for (const [name, device] of [['A', A], ['W', W], ['H', H]] as const) {
      expect(groupRootKeys(device.get(id))!.map(hex), `${name}: the chain`).toEqual([hex(room.self), hex(wKey)]);
      expect(hex(groupOwnerKey(device.get(id))!), `${name}: the owner`).toBe(hex(wKey));
    }
    const held = W.get(id);
    const bare = { kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: wKey, generation: 0, epoch: 20_833, seq: 50, parts: 1, createdAt: 1_800_009_000, sentAt: 1_800_009_000,
      payload: { admins: [wKey, room.self], owner: room.self, sentAt: 1_800_009_000 } };
    expect(hex(groupOwnerKey(foldGroupRows(held, [bare]).record)!), 'no link: the owner stands').toBe(hex(wKey));
    const madeUp = { ...bare, seq: 51, payload: { ...bare.payload, link: link(bytes(0x04), room.groupId, 2, room.self)[1] } };
    expect(hex(groupOwnerKey(foldGroupRows(held, [madeUp]).record)!), 'a link the owner never signed: the owner stands').toBe(hex(wKey));
    expect(W.secretFor(id).root.l.length, 'the new owner\'s card carries the chain of two').toBe(1);
  }, 180_000);

  it('ROOT-05 (R10.3): a restore takes the chain from its entry — the owner with it; the rest as a legacy restore', async () => {
    const { A, H, id, room, wKey, deviceFor, passes } = await world();
    const entry: any = groupRecoveryEntry(H.get(id));
    expect(entry.ro, 'the entry carries the chain').toEqual(A.get(id).root);
    expect(entry.aw, 'and no word').toBeUndefined();
    const R = deviceFor(identityFor(0x74));
    const restored = await R.adopt(groupsRecoverySecret(entry));
    expect(hex(restored.owner)).toBe(hex(room.self));
    await passes(R, 3);
    expect(R.get(id).admins.map(hex).sort(), 'the admins read').toEqual([hex(room.self), hex(wKey)].sort());
    const bare: any = groupRecoveryEntry({ ...H.get(id), snapshot: null });
    expect([bare.o, (bare.m ?? []).slice().sort()], 'the owner, the admins').toEqual([hex(room.self), [hex(room.self), hex(wKey)].sort()]);
    const R2 = deviceFor(identityFor(0x74));
    await expect(R2.adopt(groupsRecoverySecret({ ...entry, ro: undefined })), 'no chain').rejects.toThrow(/chain/);
  }, 180_000);

  it('ROOT-09 (R5.5 × R10): a newcomer on a forged card knows no admin\'s wallet yet — an honest co-admin\'s card, pressed, replaces it', async () => {
    const { W, id, deviceFor } = await world();
    const N = deviceFor(identityFor(0x7d));
    const card = W.secretFor(id);
    const strangerWallet = identityFor(0x7e).wallet;
    const forged = await N.adopt({ ...card, key: 'ab'.repeat(32), rosterKey: 'cd'.repeat(32), generation: 999, at: Number(card.at) + 1 }, { from: strangerWallet, replacePending: true });
    expect(Number(forged.epochs.at(-1).generation), 'the forged generation').toBe(999);
    const honest = await N.adopt({ ...W.secretFor(id), at: Number(card.at) + 2 }, { from: identityFor(0x72).wallet, replacePending: true });
    expect(Number(honest.epochs.at(-1).generation), 'any card pressed after it').toBe(0);
  }, 120_000);

  it('ROOT-11 (R10.3): a backup entry is written again for a longer chain only — not for a shorter one, which two apps of a wallet would write by turns', async () => {
    const { A, W, id, wKey, passes } = await world();
    const stored = groupRecoveryEntry(W.get(id))!;
    expect(groupsRecoveryIsStale([stored], [stored], 20_833), 'as it stands').toBe(false);
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(W, 3);
    const after = groupRecoveryEntry(W.get(id))!;
    expect(groupsRecoveryIsStale([after], [{ ...after, ro: stored.ro }], 20_833), 'a longer chain').toBe(true);
    expect(groupsRecoveryIsStale([{ ...after, ro: stored.ro }], [after], 20_833), 'a shorter one: never').toBe(false);
  }, 180_000);

  it('ROOT-13 (R9.1, R10): the base is its inviter\'s word whoever wrote it — the door\'s price, the removals, the members and the admins of a co-admin\'s roster, or of a key no admin; the owner the chain\'s', async () => {
    const { W, id, room, wKey, hKey, deviceFor } = await world();
    const card = W.secretFor(id);
    const at = 1_800_100_000;
    const roster = (sender: Uint8Array) => ({ kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: sender, generation: 0, epoch: Number(card.epoch), seq: 78, parts: 1,
      createdAt: at, sentAt: at, payload: { members: W.get(id).members, admins: [room.self, wKey], owner: wKey, sentAt: at, asOf: {},
        entryFee: '1000000000', removals: { [hex(groupMemberPublicKey(bytes(0x0d)))]: at - 50 } } });
    for (const [name, sender] of [['a co-admin', wKey], ['a key no admin', hKey]] as const) {
      const N = deviceFor(identityFor(name === 'a co-admin' ? 0x6d : 0x6c));
      const held = await N.adopt({ ...card, snapshot: { epoch: Number(card.epoch), generation: 0, admin: hex(sender), seq: 78, parts: 1 } });
      const after = foldGroupRows(held, [roster(sender)]).record;
      expect(after.snapshotApplied, `${name}: the base applied`).toBe(true);
      expect(after.entryFee, `${name}: the price`).toBe('1000000000');
      expect(Object.keys(after.removals ?? {}), `${name}: the removals`).toContain(hex(groupMemberPublicKey(bytes(0x0d))));
      expect(after.members.length, `${name}: the members`).toBe(W.get(id).members.length);
      expect(hex(groupOwnerKey(after)!), `${name}: the owner the chain\'s, the roster naming another`).toBe(hex(room.self));
      expect(after.admins.map(hex).sort(), `${name}: the admins the base\'s`).toEqual([hex(room.self), hex(wKey)].sort());
    }
  }, 120_000);

  it('ROOT-14 (R10.2): the chain is folded with the rows — a fold from the base starts from the base\'s chain, and a handover row it does not take adds no link', async () => {
    const { A, H, id, room, wKey, passes } = await world();
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(H, 3);
    const held = H.get(id);
    expect(groupRootIn(held.base?.root)!.l.length, 'its base held no link').toBe(0);
    expect(groupRootIn(held.root)!.l.length, 'the row did').toBe(1);
    const older = { kind: GROUP_KIND.PROFILE, roster: true, senderGroupKey: room.self, generation: 0, epoch: 20_833, seq: 0, parts: 1, createdAt: 1_799_999_000,
      sentAt: 1_799_999_000, payload: { name: 'earlier', sentAt: 1_799_999_000 } };
    const isHandover = (s: any) => Number(s.kind) === GROUP_KIND.ADMIN;
    const again = foldGroupRows(held, [older]).record;
    expect([groupRootIn(again.root)!.l.length, hex(groupOwnerKey(again)!)], 'the handover kept: its link again').toEqual([1, hex(wKey)]);
    const without = foldGroupRows({ ...held, controlRows: held.controlRows.filter((s: any) => !isHandover(s)) }, [older]).record;
    expect([groupRootIn(without.root)!.l.length, hex(groupOwnerKey(without)!)], 'no handover row taken: no link').toEqual([0, hex(room.self)]);
  }, 180_000);

  it('ROOT-15 (R10.2): no card adds a link to a room the device holds — pressed or handed over; a fork changes nothing; a link naming the key before it is none', async () => {
    const { A, W, id, room, wKey, hKey, deviceFor, passes } = await world();
    const short = A.secretFor(id);
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(W, 3);
    const N = deviceFor(identityFor(0x6b));
    await N.adopt({ ...short, fromBackup: true });
    expect(hex(groupOwnerKey(N.get(id))!), 'a card that stopped short: the former owner').toBe(hex(room.self));
    await N.adopt(W.secretFor(id), { from: identityFor(0x72).wallet });
    expect(hex(groupOwnerKey(N.get(id))!), 'handed over: nothing').toBe(hex(room.self));
    await N.adopt(W.secretFor(id), { from: identityFor(0x72).wallet, replacePending: true });
    expect([hex(groupOwnerKey(N.get(id))!), groupRootIn(N.get(id).root)!.l.length], 'pressed: nothing').toEqual([hex(room.self), 0]);
    const aSeed = await groupMemberSeed({ vaultSeed: identityFor(0x71).vaultSeed, groupId: room.groupId });
    await N.adopt({ ...short, root: { ...short.root, l: [link(aSeed, room.groupId, 1, hKey)] } }, { from: identityFor(0x71).wallet, replacePending: true });
    expect(hex(groupOwnerKey(N.get(id))!), 'a fork pressed: nothing').toBe(hex(room.self));
    await expect(deviceFor(identityFor(0x6a)).adopt({ ...short, root: { ...short.root, l: [link(aSeed, room.groupId, 1, room.self)] } }), 'no handover').rejects.toThrow(/chain/);
  }, 180_000);

  it('ROOT-16 (R4.1): no card and no backup entry points at the roster of this device\'s own key change — the next invite writes one', async () => {
    const { W, id, hKey, passes } = await world();
    await W.remove(id, hKey);
    await passes(W, 3);
    const held = W.get(id).snapshot;
    expect([hex(held.admin), held.kc], 'its key change\'s own roster').toEqual([hex(W.get(id).self), true]);
    expect(W.snapshotPlan(id), 'not fresh').not.toBeNull();
    const entry: any = groupRecoveryEntry(W.get(id));
    expect(Boolean(entry.s && entry.s.a === hex(held.admin) && entry.s.q === held.seq && entry.s.e === held.epoch && Number(entry.n) === Number(held.generation)), 'no entry pointer at it').toBe(false);
    await W.ensureSnapshot(id);
    expect(W.get(id).snapshot.kc, 'a roster of its own after it').toBeUndefined();
  }, 180_000);

  it('ROOT-16b (R4.1): the owner\'s own key change keeps its mark when its roster is read back — the owner\'s roster as it is (MEASURED round 285, G1-325)', async () => {
    const { A, id, hKey, passes } = await world();
    await A.remove(id, hKey);
    await passes(A, 3);
    const held = A.get(id).snapshot;
    expect([hex(held.admin), held.kc], 'its key change\'s own roster, read back').toEqual([hex(A.get(id).self), true]);
    expect(A.snapshotPlan(id), 'not fresh').not.toBeNull();
    const entry: any = groupRecoveryEntry(A.get(id));
    expect(Boolean(entry.s && entry.s.a === hex(held.admin) && entry.s.q === held.seq && entry.s.e === held.epoch && Number(entry.n) === Number(held.generation)), 'no entry at it').toBe(false);
  }, 180_000);

  it('ROOT-17 (R9.1): a restore whose entry points at a roster of a key no longer an admin starts from it all the same — every member; the rows after it say the admins', async () => {
    const { A, W, id, room, wKey, deviceFor, passes, chain } = await world();
    chain.clock += 16 * 86_400;
    await passes(W, 3);
    await W.ensureSnapshot(id);
    await passes(A, 3);
    await A.setAdmins(id, [room.self]);
    await passes(A);
    await passes(W, 3);
    const entry: any = groupRecoveryEntry(W.get(id));
    expect(entry.s.a, 'its own roster').toBe(hex(wKey));
    const R = deviceFor(identityFor(0x72));
    await R.adopt(groupsRecoverySecret(entry));
    await passes(R, 3);
    const held = R.get(id);
    expect(held.snapshotApplied, 'its base read').toBe(true);
    expect(held.members.map((m: any) => hex(m.groupKey)).sort(), 'every member').toEqual(W.get(id).members.map((m: any) => hex(m.groupKey)).sort());
    expect(held.admins.map(hex), 'the owner\'s row after it: no admin').toEqual([hex(room.self)]);
  }, 180_000);

  it('ROOT-18 (R10.2): a handover row refused as late takes its own link back — the one kept from that very place, by its signer; a copy anywhere else takes nothing', async () => {
    const { A, H, id, room, wKey, deviceFor, passes } = await world();
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(H, 3);
    const held = H.get(id);
    const [key, sig, place] = groupRootIn(held.root)!.l[0];
    expect([key, typeof place], 'the link kept with its row\'s place').toEqual([hex(wKey), 'string']);
    const [generation, epoch, seq] = String(place).split('.').map(Number);
    const lateAt = (over: any) => ({ kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: room.self, generation, epoch, seq, parts: 1, createdAt: 1_800_020_000,
      sentAt: 1_800_020_000, late: true, payload: { admins: [room.self, wKey], owner: wKey, link: sig, sentAt: 1_800_020_000 }, ...over });
    expect(groupRootIn(foldGroupRows(held, [lateAt({ seq: seq + 1 })]).record.root)!.l.length, 'a copy at another place: nothing').toBe(1);
    expect(groupRootIn(foldGroupRows(held, [lateAt({ epoch: epoch + 1 })]).record.root)!.l.length, 'another day: nothing').toBe(1);
    expect(groupRootIn(foldGroupRows(held, [lateAt({ senderGroupKey: wKey })]).record.root)!.l.length, 'another writer at its place: nothing').toBe(1);
    const taken = foldGroupRows({ ...held, controlRows: held.controlRows.filter((s: any) => Number(s.kind) !== GROUP_KIND.ADMIN) }, [lateAt({})]).record;
    expect([groupRootIn(taken.root)!.l.length, hex(groupOwnerKey(taken)!)], 'its own link back: the owner before it').toEqual([0, hex(room.self)]);
    const entry: any = groupRecoveryEntry(held);
    expect([entry.s?.a, groupRootIn(entry.ro)!.l.length], 'the entry: its chain ahead of its base').toEqual([hex(room.self), 1]);
    const R = deviceFor(identityFor(0x74));
    await R.adopt(groupsRecoverySecret(entry));
    await passes(R, 3);
    const restored = R.get(id);
    expect(groupRootIn(restored.base?.root)!.l.length, 'its base holds the link').toBe(1);
    const back = foldGroupRows({ ...restored, controlRows: restored.controlRows.filter((s: any) => Number(s.kind) !== GROUP_KIND.ADMIN) }, [lateAt({})]).record;
    expect([groupRootIn(back.root)!.l.length, hex(groupOwnerKey(back)!)], 'there too: the owner before it').toEqual([0, hex(room.self)]);
    const seat = back.members.find((m: any) => hex(m.groupKey) === hex(wKey));
    const from = 1_800_030_000;
    const admit = (i: number, at: number) => ({ kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: room.self, generation: 0, epoch: Math.floor(at / 86_400), seq: 2000 + i,
      parts: 1, createdAt: at, sentAt: at, payload: { members: [seat], sentAt: at } });
    const copies = Array.from({ length: 12 }, (_, i) => lateAt({ seq: seq + 100 + i, createdAt: from + 2 * GROUP_CONTROL_LOG_MAX - 40 + i, sentAt: from + 2 * GROUP_CONTROL_LOG_MAX - 40 + i }));
    const flooded = foldGroupRows(back, [...Array.from({ length: 2 * GROUP_CONTROL_LOG_MAX + 6 }, (_, i) => admit(i, from + i)), ...copies]).record;
    expect([flooded.controlRows.some((s: any) => s.late === true), groupRootIn(flooded.base?.root)!.l.length], 'the late row gone into the base: its link taken back there').toEqual([false, 0]);
    expect(flooded.controlRows.some((s: any) => s.seq >= seq + 100 && s.seq < seq + 112 && s.sender === hex(room.self)), 'the copies dropped as refused').toBe(false);
    const refold = foldGroupRows(flooded, [admit(-1, from - 30)]);
    expect([refold.refolded, groupRootIn(refold.record.root)!.l.length, hex(groupOwnerKey(refold.record)!)], 'a fold from the base: the owner before it').toEqual([true, 0, hex(room.self)]);
  }, 300_000);

  it('ROOT-19 (R4.1, R7.1): the base a restore starts from is never the roster of this device\'s own key change — after another co-admin\'s, the entry keeps the base before it', async () => {
    const { A, W, H, id, room, wKey, hKey, candidateOf, passes } = await world();
    const [x, y] = [await candidateOf(0x75), await candidateOf(0x76)];
    await A.admit(id, [x, y]);
    await passes(A);
    await A.setAdmins(id, [room.self, wKey, hKey]);
    await passes(A);
    await passes(W, 3);
    await passes(H, 3);
    await W.remove(id, x.groupKey);
    await passes(W, 3);
    await passes(H, 3);
    const kc = W.get(id).snapshot;
    expect(kc.kc, 'its key change\'s own roster').toBe(true);
    await H.remove(id, y.groupKey);
    await passes(H, 3);
    await passes(W, 3);
    expect(Number(W.get(id).epochs.at(-1).generation), 'W72 on g2').toBe(2);
    const entry: any = groupRecoveryEntry(W.get(id));
    expect(Boolean(entry?.s && entry.s.a === hex(wKey) && entry.s.q === kc.seq && entry.s.e === kc.epoch && Number(entry.n) === Number(kc.generation)), 'never the key change\'s own roster').toBe(false);
  }, 240_000);

  it('ROOT-20 (R10.2): the owner at each row is the chain\'s key at that row\'s place — a card\'s or an entry\'s chain ahead of its base judges the rows before the handover against its signer (MEASURED round 286, G5-322)', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, candidateOf, passes, chain } = await world();
    const x = await candidateOf(0x75);
    await A.admit(id, [x]);
    await passes(A);
    await A.setAdmins(id, [room.self, wKey, hKey]);
    await passes(A);
    chain.clock += 16 * 86_400;
    await passes(A, 3);
    await A.ensureSnapshot(id);
    await passes(A, 3);
    await passes(W, 3);
    await passes(H, 3);
    expect(hex(W.get(id).snapshot.admin), 'W72\'s pointer the owner\'s roster').toBe(hex(room.self));
    await A.setAdmins(id, [room.self, wKey, x.groupKey]);
    await passes(A);
    await A.transferOwnership(id, x.groupKey);
    await passes(A);
    await passes(W, 3);
    await passes(H, 3);
    const admins = W.get(id).admins.map(hex).sort();
    expect([admins.includes(hex(hKey)), admins.includes(hex(x.groupKey))], 'H74 no admin, X75 one').toEqual([false, true]);
    const card = W.secretFor(id);
    expect([card.snapshot?.admin, groupRootIn(card.root)!.l.length], 'the card: its chain ahead of its base').toEqual([hex(room.self), 1]);
    const N = deviceFor(identityFor(0x7a));
    await N.adopt(card);
    await passes(N, 3);
    expect([hex(groupOwnerKey(N.get(id))!), N.get(id).admins.map(hex).sort()], 'the newcomer: the room\'s owner and admins').toEqual([hex(x.groupKey), admins]);
    const entry: any = groupRecoveryEntry(H.get(id));
    expect([entry.s?.a, groupRootIn(entry.ro)!.l.length], 'the entry: its chain ahead of its base').toEqual([hex(room.self), 1]);
    const R = deviceFor(identityFor(0x74));
    await R.adopt(groupsRecoverySecret(entry));
    await passes(R, 3);
    expect([hex(groupOwnerKey(R.get(id))!), R.get(id).admins.map(hex).sort()], 'the restore: the room\'s owner and admins').toEqual([hex(x.groupKey), admins]);
  }, 300_000);

  it('ROOT-21 (R10.2, R4.1): an owner removes an admin with a key change, then hands the room on — its wallet\'s restore takes its own key change (MEASURED round 286, G5-323)', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, passes, chain } = await world();
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(W, 3);
    await passes(H, 3);
    chain.clock += 86_400;
    await passes(W, 3);
    await W.remove(id, room.self);
    await passes(W, 3);
    await passes(H, 3);
    chain.clock += 3_600;
    await passes(W, 3);
    await W.transferOwnership(id, hKey);
    await passes(W, 3);
    await passes(H, 3);
    expect(Number(W.get(id).epochs.at(-1).generation), 'W72 on its key change\'s generation').toBe(1);
    const R = deviceFor(identityFor(0x72));
    await R.adopt(groupsRecoverySecret(groupRecoveryEntry(W.get(id))));
    await passes(R, 3);
    expect([Number(R.get(id).epochs.at(-1).generation), hex(groupOwnerKey(R.get(id))!), R.get(id).admins.map(hex).sort()], 'the restore: its own key change, the room as it stands')
      .toEqual([1, hex(hKey), W.get(id).admins.map(hex).sort()]);
  }, 300_000);

  it('ROOT-22 (R10.2): only the handover row itself moves the owner at the fold\'s rows — at its link\'s place, by its signer, and not one older than the base; a copy elsewhere or by another writer moves nothing', async () => {
    const { A, W, id, room, wKey, hKey, deviceFor, passes, chain } = await world();
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(W, 3);
    await W.ensureSnapshot(id);
    await passes(W, 3);
    const card = W.secretFor(id);
    expect(card.snapshot?.admin, 'the card at the new owner\'s roster').toBe(hex(wKey));
    const N = deviceFor(identityFor(0x7b));
    await N.adopt(card);
    await W.setAdmins(id, [wKey, room.self, hKey]);
    await passes(W);
    await passes(N, 3);
    const admins = W.get(id).admins.map(hex).sort();
    expect(admins, 'the new owner named H74').toContain(hex(hKey));
    expect([hex(groupOwnerKey(N.get(id))!), N.get(id).admins.map(hex).sort()], 'the handover row before the base moves no owner: the new owner\'s row taken').toEqual([hex(wKey), admins]);
    const held = N.get(id);
    const [, sig, place] = groupRootIn(held.root)!.l[0];
    const [generation, epoch, seq] = String(place).split('.').map(Number);
    const at = chain.clock + 600;
    const day = Math.floor(at / 86_400);
    const demote = { kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: room.self, generation: 0, epoch: day, seq: 900, parts: 1, createdAt: at, sentAt: at,
      payload: { admins: [room.self, wKey], sentAt: at } };
    const copy = (over: any) => ({ kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: room.self, generation: 0, epoch: day, seq: 901, parts: 1, createdAt: at + 60, sentAt: at + 60,
      payload: { admins: [room.self, wKey], owner: wKey, link: sig, sentAt: at + 60 }, ...over });
    expect(foldGroupRows(held, [demote, copy({})]).record.admins.map(hex).sort(), 'a copy at another place: nothing').toEqual(admins);
    expect(foldGroupRows(held, [demote, copy({ senderGroupKey: hKey, generation, epoch, seq })]).record.admins.map(hex).sort(), 'another writer at its place: nothing').toEqual(admins);
  }, 300_000);

  it('ROOT-23 (R10.2): the fold on top starts from the owner its kept rows left it at — the key the latest link names whose handover row it keeps; a kept row at a link\'s place by another writer is no handover', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, passes, chain } = await world();
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(W, 3);
    await passes(H, 3);
    await W.transferOwnership(id, hKey);
    await passes(W, 3);
    await passes(H, 3);
    const held = H.get(id);
    const links = groupRootIn(held.root)!.l;
    expect([links.length, hex(groupOwnerKey(held)!)], 'two links: H74 the owner').toEqual([2, hex(hKey)]);
    expect(held.admins.map(hex), 'the first owner an admin still').toContain(hex(room.self));
    const isSecond = (s: any) => Number(s.kind) === GROUP_KIND.ADMIN && `${s.generation}.${s.epoch}.${s.seq}` === links[1][2] && s.sender === hex(wKey);
    expect(held.controlRows.filter(isSecond).length, 'the second handover row kept').toBe(1);
    const at = chain.clock + 600;
    const row = { kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: wKey, generation: 0, epoch: Math.floor(at / 86_400), seq: 950, parts: 1, createdAt: at, sentAt: at,
      payload: { admins: [wKey, hKey], sentAt: at } };
    expect(foldGroupRows(held, [row]).record.admins.map(hex), 'both handover rows kept: refused').toContain(hex(room.self));
    const forged = { ...held, controlRows: held.controlRows.map((s: any) => (isSecond(s) ? { ...s, sender: hex(room.self) } : s)) };
    expect(foldGroupRows(forged, [row]).record.admins.map(hex), 'the latest link met the first: taken').not.toContain(hex(room.self));
    await H.ensureSnapshot(id);
    await passes(H, 3);
    const N = deviceFor(identityFor(0x7c));
    await N.adopt(H.secretFor(id));
    await passes(N, 3);
    const late = chain.clock + 600;
    const day = Math.floor(late / 86_400);
    const copy = { kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: room.self, generation: 0, epoch: day, seq: 940, parts: 1, createdAt: late, sentAt: late,
      payload: { admins: [room.self, wKey, hKey], owner: wKey, link: links[0][1], sentAt: late } };
    const bare = { ...N.get(id), controlRows: N.get(id).controlRows.filter((s: any) => Number(s.kind) !== GROUP_KIND.ADMIN) };
    const copied = foldGroupRows(bare, [copy]).record;
    expect(copied.controlRows.some((s: any) => s.seq === 940 && s.ok === false), 'the copy kept, refused').toBe(true);
    const demote = { kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: hKey, generation: 0, epoch: day, seq: 941, parts: 1, createdAt: late + 60, sentAt: late + 60,
      payload: { admins: [hKey, room.self], sentAt: late + 60 } };
    expect(foldGroupRows(copied, [demote]).record.admins.map(hex), 'the owner\'s row on top: taken').not.toContain(hex(wKey));
  }, 300_000);

  it('ROOT-24 (R10.2): two handovers on one day keep one place — each writer\'s lane numbers its rows alike; every device takes the new owner\'s rows after both (MEASURED round 287, G5-325, G1-328)', async () => {
    const { A, W, H, id, room, wKey, hKey, passes, chain } = await world();
    chain.clock += 86_400;
    for (const device of [A, W, H]) await passes(device, 3);
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(W, 3);
    await W.transferOwnership(id, hKey);
    await passes(W, 3);
    for (const device of [A, H]) await passes(device, 3);
    const links = groupRootIn(H.get(id).root)!.l;
    expect([links.length, links[0][2] === links[1][2]], 'two links, at one place').toEqual([2, true]);
    await H.setAdmins(id, [hKey, wKey]);
    await passes(H);
    for (const [name, device] of [['A', A], ['W', W], ['H', H]] as const) {
      await passes(device, 3);
      expect([hex(groupOwnerKey(device.get(id))!), device.get(id).admins.map(hex).sort()], `${name}: the owner demoted the first owner`).toEqual([hex(hKey), [hex(hKey), hex(wKey)].sort()]);
    }
  }, 300_000);

  it('ROOT-25 (R10.2): a card whose later link\'s place is moved or left out — its newcomer takes the owner\'s rows on top all the same (MEASURED round 287, G5-326)', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, passes, chain } = await world();
    await A.setAdmins(id, [room.self, wKey, hKey]);
    await passes(A);
    await A.transferOwnership(id, wKey);
    await passes(A);
    await passes(W, 3);
    await passes(H, 3);
    chain.clock += 86_400;
    for (const device of [A, W, H]) await passes(device, 3);
    await W.transferOwnership(id, hKey);
    await passes(W, 3);
    for (const device of [A, H]) await passes(device, 3);
    const card = A.secretFor(id);
    expect([card.snapshot?.admin, groupRootIn(card.root)!.l.length], 'the card: its pointer before both').toEqual([hex(room.self), 2]);
    for (const [form, fill, place] of [['moved', 0x7d, '0.1.4000'], ['none', 0x7e, null]] as const) {
      const [key, sig] = card.root.l[1];
      const N = deviceFor(identityFor(fill));
      await N.adopt({ ...card, root: { ...card.root, l: [card.root.l[0], place ? [key, sig, place] : [key, sig]] } });
      await passes(N, 3);
      expect(hex(groupOwnerKey(N.get(id))!), `${form}: the owner`).toBe(hex(hKey));
      const admins = form === 'moved' ? [hKey, wKey] : [hKey, room.self];
      await H.setAdmins(id, admins);
      await passes(H);
      await passes(N, 3);
      expect(N.get(id).admins.map(hex).sort(), `${form}: the owner's row on top taken`).toEqual(admins.map(hex).sort());
    }
  }, 300_000);

  it('ROOT-26 (R10.2): rows that go into the base before their handover row are judged there against its signer — a fold from the base keeps what they set (MEASURED round 287, G1-329)', async () => {
    const { A, W, id, room, wKey, hKey, deviceFor, candidateOf, passes, chain } = await world();
    const x = await candidateOf(0x75);
    await A.admit(id, [x]);
    await passes(A);
    await A.setAdmins(id, [room.self, wKey, hKey]);
    await passes(A);
    chain.clock += 16 * 86_400;
    await passes(A, 3);
    await A.ensureSnapshot(id);
    await passes(A, 3);
    await passes(W, 3);
    await A.setEntryFee(id, '1000000000');
    await passes(A);
    await A.transferOwnership(id, x.groupKey);
    await passes(A);
    await passes(W, 3);
    const N = deviceFor(identityFor(0x7a));
    await N.adopt(W.secretFor(id));
    await passes(N, 3);
    const rec = N.get(id);
    expect([rec.entryFee, hex(groupOwnerKey(rec)!)], 'the price, the owner').toEqual(['1000000000', hex(x.groupKey)]);
    const kept = rec.controlRows;
    const at = kept.findIndex((s: any) => Number(s.kind) === GROUP_KIND.ADMIN && s.sender === hex(room.self) && s.ok === true && JSON.stringify(s.payload).includes('"link"'));
    expect(at, 'the handover row kept, after the price').toBeGreaterThan(0);
    const seat = rec.members.find((m: any) => hex(m.groupKey) === hex(wKey));
    const day0 = Number(kept[kept.length - 1].epoch);
    const t0 = chain.clock;
    const mk = (i: number, from = t0) => ({ kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: x.groupKey, generation: 0, epoch: day0, seq: 1000 + i, parts: 1,
      createdAt: from + i, sentAt: from + i, payload: { members: [seat], sentAt: from + i } });
    const rows = Array.from({ length: 512 + at - kept.length }, (_, i) => mk(i));
    const spilled = foldGroupRows({ ...rec, rosterCursor: Math.max(Number(rec.rosterCursor ?? 0), day0 + 1) }, rows).record;
    expect([(spilled.baseRows ?? []).length > 0, spilled.controlRows.some((s: any) => s.seq === kept[at].seq && s.sender === kept[at].sender)], 'spilled, the handover row still kept').toEqual([true, true]);
    expect(spilled.entryFee, 'after the spill').toBe('1000000000');
    const again = foldGroupRows(spilled, [{ ...mk(-1, t0 - 30), seq: 999 }]);
    expect([again.refolded, again.record.entryFee], 'a fold from the base: the price stands').toEqual([true, '1000000000']);
  }, 300_000);

  it('ROOT-27 (R2.2): a row written before its writer was named an admin is no admin\'s — read after the naming went into the base, past twice the kept rows\' bound (MEASURED round 289, G5-329)', async () => {
    const { A, W, id, room, wKey, hKey, candidateOf, passes } = await world();
    await A.setAdmins(id, [room.self, wKey, hKey]);
    await passes(A);
    await passes(W, 3);
    const held = W.get(id);
    const naming = held.controlRows.find((s: any) => Number(s.kind) === GROUP_KIND.ADMIN && s.ok === true && JSON.stringify(s.payload).includes(hex(hKey)));
    expect(naming, 'the owner named H74').toBeTruthy();
    const named = Number(naming.createdAt);
    const seat = held.members.find((m: any) => hex(m.groupKey) === hex(wKey));
    const admit = (who: Uint8Array, seq: number, at: number, member: any) => ({ kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: who, generation: 0,
      epoch: Math.floor(at / 86_400), seq, parts: 1, createdAt: at, sentAt: at, payload: { members: [member], sentAt: at } });
    const spilled = foldGroupRows(held, Array.from({ length: 2 * GROUP_CONTROL_LOG_MAX + 6 }, (_, i) => admit(wKey, 3000 + i, named + 100 + i, seat))).record;
    expect([spilled.controlRows.some((s: any) => s.k === naming.k), spilled.admins.map(hex).includes(hex(hKey))], 'the naming in the base, H74 an admin').toEqual([false, true]);
    const [x, y] = [await candidateOf(0x75), await candidateOf(0x76)];
    const before = foldGroupRows(spilled, [admit(hKey, 1, named - 60, x)]).record;
    expect(before.members.some((m: any) => hex(m.groupKey) === hex(x.groupKey)), 'written before its naming: no admin\'s row').toBe(false);
    const after = foldGroupRows(spilled, [admit(hKey, 2, named + 30, y)]).record;
    expect(after.members.some((m: any) => hex(m.groupKey) === hex(y.groupKey)), 'written after it: taken').toBe(true);
  }, 300_000);

  it('ROOT-28 (R2.2): a roster restates admins named before it and names no moment — a newcomer takes an earlier row of an admin its base names', async () => {
    const { A, W, id, wKey, deviceFor, candidateOf, passes, chain } = await world();
    chain.clock += 16 * 86_400;
    await passes(A, 3);
    await A.ensureSnapshot(id);
    await passes(A, 3);
    const N = deviceFor(identityFor(0x7b));
    await N.adopt(A.secretFor(id));
    await passes(N, 3);
    const held = N.get(id);
    expect([held.admins.map(hex).includes(hex(wKey)), held.adminSince?.[hex(wKey)]], 'W72 an admin from the base roster, with no moment').toEqual([true, undefined]);
    const N2 = deviceFor(identityFor(0x7e));
    await N2.adopt({ ...A.secretFor(id), admins: [] });
    await passes(N2, 3);
    const held2 = N2.get(id);
    expect([held2.admins.map(hex).includes(hex(wKey)), held2.adminSince?.[hex(wKey)]], 'W72 an admin from a base on a card naming no admins, with no moment').toEqual([true, undefined]);
    const y = await candidateOf(0x76);
    const at = Number(held.baseAt[0]) - 60;
    const row = { kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: wKey, generation: 0, epoch: Math.floor(at / 86_400), seq: 77, parts: 1, createdAt: at, sentAt: at,
      payload: { members: [y], sentAt: at } };
    expect(foldGroupRows(held, [row]).record.members.some((m: any) => hex(m.groupKey) === hex(y.groupKey)), 'taken').toBe(true);
  }, 240_000);

  it('ROOT-29 (R2.1): a row of a roster lane older than the roster a base is, that its writer had read, is in that base — refused there, it stays refused on a newcomer (MEASURED round 290, G5-330, G1-332)', async () => {
    const { W, id, room, wKey, hKey, deviceFor, candidateOf } = await world();
    const card = W.secretFor(id);
    const at = 1_800_100_000;
    const day = Math.floor((at - 600) / 86_400);
    const y = await candidateOf(0x76);
    const early = (seq: number) => ({ kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: hKey, generation: 0, epoch: day, seq, parts: 1, createdAt: at - 600, sentAt: at - 600,
      payload: { members: [y], sentAt: at - 600 } });
    const roster = { kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: room.self, generation: 0, epoch: Number(card.epoch), seq: 78, parts: 1, createdAt: at, sentAt: at,
      payload: { members: W.get(id).members, admins: [room.self, wKey, hKey], owner: room.self, sentAt: at, asOf: { [hex(hKey)]: { epoch: day, seq: 5, g: 0 } } } };
    const N = deviceFor(identityFor(0x6e));
    const held = await N.adopt({ ...card, snapshot: { epoch: Number(card.epoch), generation: 0, admin: hex(room.self), seq: 78, parts: 1 } });
    const based = foldGroupRows(held, [roster]).record;
    expect([based.snapshotApplied, based.admins.map(hex).includes(hex(hKey))], 'the base: H74 an admin').toEqual([true, true]);
    const seated = (r: any) => r.members.some((m: any) => hex(m.groupKey) === hex(y.groupKey));
    expect(seated(foldGroupRows(based, [early(3)]).record), 'read by the roster\'s writer: in the base, refused there').toBe(false);
    expect(seated(foldGroupRows(based, [early(9)]).record), 'not read by it: folded').toBe(true);
    const q = await candidateOf(0x79);
    const other = { kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: room.self, generation: 0, epoch: day, seq: 30, parts: 1, createdAt: at - 900, sentAt: at - 900,
      payload: { members: [q], sentAt: at - 900 } };
    const afterOther = foldGroupRows(based, [other, early(3)]).record;
    expect([afterOther.members.some((m: any) => hex(m.groupKey) === hex(q.groupKey)), seated(afterOther)], 'the other taken; the base\'s word on this one stands').toEqual([true, false]);
    const seatRow = { kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: room.self, generation: 0, epoch: day, seq: 4, parts: 1, createdAt: at - 300, sentAt: at - 300,
      payload: { members: [{ groupKey: based.self }], sentAt: at - 300, asOf: { [hex(wKey)]: { epoch: day, seq: 7, g: 0 } } } };
    const roomRead = { ...roster, payload: { ...roster.payload, asOf: { ...roster.payload.asOf, [hex(room.self)]: { epoch: day, seq: 9, g: 0 } } } };
    const seatedBase = foldGroupRows(await deviceFor(identityFor(0x6f)).adopt({ ...card, snapshot: { epoch: Number(card.epoch), generation: 0, admin: hex(room.self), seq: 78, parts: 1 } }), [roomRead]).record;
    const noted = foldGroupRows(seatedBase, [{ ...seatRow, payload: { ...seatRow.payload, members: [{ groupKey: seatedBase.self }] } }]).record;
    expect(noted.seatSeen?.lanes?.[hex(wKey).slice(0, 16)], 'what the admission seating it had read').toEqual({ g: 0, epoch: day, seq: 7 });
  }, 240_000);

  it('ROOT-30 (R6.1): a leave of a key not seated, or of one whose leave waits already, is not taken — a member\'s own leaves go first as refused rows (MEASURED round 290, G5-331)', async () => {
    const { W, id, room, hKey, candidateOf } = await world();
    const stranger = (await candidateOf(0x77)).groupKey;
    const at = 1_800_100_000;
    const leave = (seq: number, who: Uint8Array) => ({ kind: GROUP_KIND.LEAVE, senderGroupKey: who, generation: 0, epoch: Math.floor(at / 86_400), seq, parts: 1,
      createdAt: at + seq, sentAt: at + seq, payload: { groupKey: who, sentAt: at + seq } });
    const kept = foldGroupRows(W.get(id), [leave(1, hKey), leave(2, hKey), leave(3, stranger)]).record.controlRows;
    const ok = (seq: number, who: Uint8Array) => kept.find((s: any) => Number(s.kind) === GROUP_KIND.LEAVE && s.seq === seq && s.sender === hex(who))?.ok;
    expect([ok(1, hKey), ok(2, hKey), ok(3, stranger)], 'the first taken; its repeat and a stranger\'s: refused').toEqual([true, false, false]);
    const rosterLeave = (seq: number, who: Uint8Array) => ({ ...leave(seq, who), roster: true, createdAt: at + 100 + seq, sentAt: at + 100 + seq, payload: { groupKey: who, sentAt: at + 100 + seq } });
    const keptRoster = foldGroupRows(W.get(id), [rosterLeave(11, hKey), rosterLeave(12, hKey), rosterLeave(13, stranger)]).record.controlRows;
    const okRoster = (seq: number, who: Uint8Array) => keptRoster.find((s: any) => Number(s.kind) === GROUP_KIND.LEAVE && s.seq === seq && s.sender === hex(who))?.ok;
    expect([okRoster(11, hKey), okRoster(12, hKey), okRoster(13, stranger)], 'a roster lane\'s: the first taken; again, and a stranger\'s: refused').toEqual([true, false, false]);
    const base = W.get(id);
    expect(Array.isArray(base.baseAt), 'W72 started from a snapshot').toBe(true);
    const before = Number(base.baseAt[0]) - 60;
    const early = { ...leave(21, room.self), createdAt: before, sentAt: before, epoch: Math.floor(before / 86_400), payload: { groupKey: room.self, sentAt: before } };
    expect(foldGroupRows(base, [early]).record.controlRows.find((s: any) => Number(s.kind) === GROUP_KIND.LEAVE && s.seq === 21)?.ok, 'older than the base: refused').toBe(false);
  }, 240_000);

  it('ROOT-31 (R2.1): the days a key change was taken over before they were read clean count as unread for the soft bound (MEASURED round 290, G1-334)', async () => {
    const { W, id, wKey, chain } = await world();
    const held = W.get(id);
    const at = chain.clock + 600;
    const day = Math.floor(at / 86_400);
    const seat = held.members.find((m: any) => hex(m.groupKey) === hex(wKey));
    const rows = Array.from({ length: GROUP_CONTROL_LOG_MAX + 40 }, (_, i) => ({ kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: wKey, generation: 0, epoch: day, seq: 4000 + i,
      parts: 1, createdAt: at + i, sentAt: at + i, payload: { members: [seat], sentAt: at + i } }));
    const ofTheDay = (r: any) => r.controlRows.filter((s: any) => s.sender === hex(wKey) && s.seq >= 4000).length;
    const read = foldGroupRows({ ...held, rosterCursor: day + 2 }, rows).record;
    expect(ofTheDay(read) < rows.length, 'past the bound, a day read clean: its oldest rows spilled').toBe(true);
    const behind = foldGroupRows({ ...held, rosterCursor: day + 2, previousRoster: { generation: 0, from: day, to: day } }, rows).record;
    expect(ofTheDay(behind), 'the day still to read: every row of it kept').toBe(rows.length);
  }, 240_000);

  it('ROOT-32 (R2.1): a row the base had read is in it only where no row older than it that the writer had not read changed the room before it (MEASURED round 291, G1-335, G5-335)', async () => {
    const { W, id, room, wKey, hKey, deviceFor, candidateOf } = await world();
    const card = W.secretFor(id);
    const at = 1_800_100_000;
    const day = Math.floor((at - 600) / 86_400);
    const z = await candidateOf(0x78);
    const naming = { kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: room.self, generation: 0, epoch: day, seq: 40, parts: 1, createdAt: at - 600, sentAt: at - 600,
      payload: { admins: [room.self, wKey, hKey], sentAt: at - 600 } };
    const admitZ = { kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: hKey, generation: 0, epoch: day, seq: 2, parts: 1, createdAt: at - 300, sentAt: at - 300,
      payload: { members: [z], sentAt: at - 300 } };
    const roster = { kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: wKey, generation: 0, epoch: Number(card.epoch), seq: 78, parts: 1, createdAt: at, sentAt: at,
      payload: { members: W.get(id).members, admins: [room.self, wKey], owner: room.self, sentAt: at, asOf: { [hex(hKey)]: { epoch: day, seq: 5, g: 0 } } } };
    const N = deviceFor(identityFor(0x6d));
    const held = await N.adopt({ ...card, snapshot: { epoch: Number(card.epoch), generation: 0, admin: hex(wKey), seq: 78, parts: 1 } }, { from: identityFor(0x72).wallet });
    const based = foldGroupRows(held, [roster]).record;
    const seated = (r: any) => r.members.some((m: any) => hex(m.groupKey) === hex(z.groupKey));
    expect([based.snapshotApplied, String(based.invitedBy ?? '').toLowerCase()], 'its inviter\'s roster, its base').toEqual([true, hex(wKey)]);
    expect(seated(foldGroupRows(based, [admitZ]).record), 'alone: in the base, refused there').toBe(false);
    expect(seated(foldGroupRows(based, [naming, admitZ]).record), 'after the naming the base had not read: folded, as on every device that read along').toBe(true);
  }, 240_000);

  it('ROOT-33 (R4.1): a card points at a roster its invitee takes the word of — a device holding another admin\'s roster writes its own first (MEASURED round 291, G5-333)', async () => {
    const { A, W, id, room, wKey, deviceFor, candidateOf, passes, chain } = await world();
    chain.clock += 16 * 86_400;
    await passes(A, 3);
    await passes(W, 3);
    await W.ensureSnapshot(id);
    await passes(W, 3);
    expect(hex(W.get(id).snapshot.admin), 'W72\'s own roster').toBe(hex(wKey));
    const X = deviceFor(identityFor(0x75));
    await X.adopt(W.secretFor(id), { from: identityFor(0x72).wallet });
    const x = await candidateOf(0x75);
    await A.admit(id, [x]);
    await passes(A);
    await A.setAdmins(id, [room.self, wKey, x.groupKey]);
    await passes(A);
    await passes(X, 3);
    expect([hex(X.get(id).snapshot.admin), X.get(id).admins.map(hex).includes(hex(x.groupKey))], 'X75 an admin, its pointer W72\'s roster').toEqual([hex(wKey), true]);
    expect(X.snapshotPlan(id), 'not its own, not the owner\'s: not fresh').not.toBeNull();
  }, 240_000);

  it('ROOT-34 (R6.1): a roster lane\'s leave of a key no admin at its row is a member\'s — it waits for its write-down (MEASURED round 292, G1-338, G5-337)', async () => {
    const { A, W, H, id, room, wKey, passes, chain } = await world();
    await A.setAdmins(id, [room.self]);
    await passes(A);
    await passes(H, 3);
    expect(H.get(id).admins.map(hex), 'W72 demoted').not.toContain(hex(wKey));
    const at = chain.clock + 600;
    const leave = { kind: GROUP_KIND.LEAVE, roster: true, senderGroupKey: wKey, generation: 0, epoch: Math.floor(at / 86_400), seq: 60, parts: 1, createdAt: at, sentAt: at,
      payload: { groupKey: wKey, sentAt: at } };
    const after = foldGroupRows(H.get(id), [leave]).record;
    expect([after.members.some((m: any) => hex(m.groupKey) === hex(wKey)), Number(after.leaving?.[hex(wKey)] ?? 0) > 0], 'seated still, its leave waiting').toEqual([true, true]);
  }, 240_000);

  it('ROOT-35 (R4.1): a pointer never moves back to an earlier roster of the same day (MEASURED round 292, G1-340)', async () => {
    const { W, id, room, wKey, chain } = await world();
    const held = W.get(id);
    const at = chain.clock + 600;
    const day = Math.floor(at / 86_400);
    const roster = (seq: number, when: number) => ({ kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: room.self, generation: 0, epoch: day, seq, parts: 1, createdAt: when, sentAt: when,
      payload: { members: held.members, admins: [room.self, wKey], owner: room.self, sentAt: when,
        asOf: { [hex(room.self)]: { epoch: day, seq: 90, g: 0 }, [hex(wKey)]: { epoch: day, seq: 90, g: 0 } } } });
    const later = foldGroupRows(held, [roster(9, at)]).record;
    expect([later.snapshot?.seq, hex(later.snapshot?.admin ?? new Uint8Array())], 'the owner\'s roster of the day: the pointer').toEqual([9, hex(room.self)]);
    const own = { ...held, snapshot: { epoch: day, generation: 0, admin: wKey, seq: 3, parts: 1, at: at + 600 } };
    expect(foldGroupRows(own, [roster(9, at)]).record.snapshot?.seq, 'an earlier one of the same day read after it: the pointer stays').toBe(3);
  }, 240_000);

  it('ROOT-38 (R2.2): the chain\'s owner is an admin of a base only where its snapshot names it — its rows from before its naming are no admin\'s on a newcomer either (MEASURED round 297, G5-344)', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, candidateOf, passes, chain } = await world();
    await A.setAdmins(id, [room.self, wKey, hKey]);
    await passes(A);
    await passes(W, 3);
    await passes(H, 3);
    expect(H.get(id).admins.map(hex), 'H74 an admin on its own app').toContain(hex(hKey));
    chain.clock += 16 * 86_400;
    await passes(A, 2);
    await passes(W, 2);
    await passes(H, 2);
    await A.setAdmins(id, [room.self, wKey]);
    await passes(A, 2);
    await passes(W, 2);
    await W.ensureSnapshot(id);
    expect(W.get(id).snapshot.admin && hex(W.get(id).snapshot.admin), 'W72\'s own roster').toBe(hex(wKey));
    chain.clock += 600;
    const stray = await candidateOf(0x8b);
    await H.admit(id, [stray]);
    chain.clock += 600;
    await A.transferOwnership(id, hKey);
    await passes(A, 2);
    await passes(W, 2);
    expect(hex(groupOwnerKey(W.get(id))!), 'the chain\'s owner on W72').toBe(hex(hKey));
    expect(groupMember(W.get(id), stray.groupKey), 'a row of no admin: not taken by W72').toBeFalsy();
    const card = W.secretFor(id);
    expect(String(card.snapshot.admin).toLowerCase(), 'the base its roster from before the handover').toBe(hex(wKey));
    const N = deviceFor(identityFor(0x8a));
    await N.adopt(card);
    await W.admit(id, [await candidateOf(0x8a)]);
    await passes(W, 2);
    await passes(N, 3);
    const seen = N.get(id);
    expect(hex(groupOwnerKey(seen)!), 'the chain\'s owner').toBe(hex(hKey));
    expect(groupMember(seen, stray.groupKey), 'MEASURED round 297: the new owner\'s row from before its naming taken on the newcomer alone').toBeFalsy();
    expect(seen.admins.map(hex).sort(), 'one admin list').toEqual(W.get(id).admins.map(hex).sort());
  }, 240_000);

  it('ROOT-39 (R10.3): an entry from a base of an earlier generation carries the chain up to the handovers of that generation — a restore across the owner\'s key change and a handover reads on (MEASURED round 297, G1-347)', async () => {
    const { A, H, id, room, wKey, hKey, deviceFor, passes, chain } = await world();
    await passes(A, 1);
    await A.remove(id, wKey);
    await passes(A, 3);
    await passes(H, 3);
    await A.transferOwnership(id, hKey);
    await passes(A, 3);
    await passes(H, 3);
    chain.clock += 86_400;
    await passes(A, 2);
    await passes(H, 2);
    const head = currentGroupEpoch(A.get(id));
    expect([head.generation, hex(groupOwnerKey(A.get(id))!)], 'g1, owner H74').toEqual([1, hex(hKey)]);
    for (const [who, fill] of [[H, 0x74], [A, 0x71]] as const) {
      const entry: any = groupRecoveryEntry(who.get(id));
      expect(Number(entry.n), 'the entry starts from the owner\'s roster of g0').toBe(0);
      expect(entry.ro?.l ?? [], 'the chain up to the handovers of g0: none').toEqual([]);
      const R = deviceFor(identityFor(fill));
      await R.adopt(groupsRecoverySecret(entry));
      await passes(R, 3);
      const held = R.get(id);
      expect([currentGroupEpoch(held).generation, hex(currentGroupEpoch(held).key)], 'MEASURED round 297: the restore on g0 for good').toEqual([1, hex(head.key)]);
      expect(hex(groupOwnerKey(held)!), 'the handover taken from its row').toBe(hex(hKey));
      expect(groupRootKeys(held)!.map(hex), 'the chain O>H74').toEqual([hex(room.self), hex(hKey)]);
    }
    const whole: any = groupRecoveryEntry({ ...A.get(id), snapshot: null });
    if (whole?.h) expect(whole.h.ro?.l?.length ?? whole.ro?.l?.length, 'the head form: the whole chain').toBe(1);
  }, 240_000);

  it('ROOT-40 (R3.2): a change of a later generation than this device\'s own claim, missing a member, judged in the pass that began with the claim, waits for the next pass (MEASURED round 297, G1-348)', async () => {
    const { A, W, H, id, room, wKey, hKey, candidateOf, passes, chain } = await world();
    const m76 = await candidateOf(0x76);
    const n79 = await candidateOf(0x79);
    await A.admit(id, [m76, n79]);
    await A.setAdmins(id, [room.self, wKey, hKey]);
    await passes(A);
    await passes(W, 3);
    await passes(H, 3);
    await H.remove(id, m76.groupKey);
    chain.clock += 5;
    await W.admit(id, [await candidateOf(0x80)]);
    chain.clock += 5;
    await passes(A, 1);
    await A.remove(id, n79.groupKey);
    await passes(A, 3);
    await passes(W, 3);
    expect(currentGroupEpoch(A.get(id)).generation, 'the room on g2').toBe(2);
    chain.clock += 7_200;
    await passes(H, 3);
    expect([currentGroupEpoch(H.get(id)).generation, hex(currentGroupEpoch(H.get(id)).key)], 'MEASURED round 297: H74 on g1 for good').toEqual([2, hex(currentGroupEpoch(A.get(id)).key)]);
  }, 240_000);

  it('ROOT-41 (R6.2): a roster not the owner\'s word, written after a newcomer\'s base and behind it, seats nobody that base does not — a leaver written down stays out (MEASURED round 298, G1-349)', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, candidateOf, passes, chain } = await world();
    const x79 = await candidateOf(0x79);
    const v77 = await candidateOf(0x77);
    const X = deviceFor(identityFor(0x79));
    await X.adopt(A.secretFor(id));
    await A.admit(id, [x79, v77]);
    await A.setAdmins(id, [room.self, wKey, hKey]);
    await passes(A);
    await passes(W, 3);
    await passes(H, 3);
    await passes(X, 3);
    chain.clock += 16 * 86_400;
    await passes(A, 2);
    await passes(W, 2);
    await passes(H, 2);
    await passes(X, 2);
    await X.leave(id);
    await passes(X, 1);
    await passes(A, 1);
    await A.ackLeaves(id);
    await passes(A, 2);
    await passes(W, 2);
    expect(groupMember(W.get(id), x79.groupKey), 'written down on W72').toBeFalsy();
    await W.ensureSnapshot(id);
    const N = deviceFor(identityFor(0x82));
    await N.adopt(W.secretFor(id));
    await W.admit(id, [await candidateOf(0x82)]);
    await passes(W, 2);
    await H.ensureSnapshot(id);
    expect(hex(H.get(id).snapshot.admin), 'H74\'s own roster').toBe(hex(hKey));
    await passes(N, 3);
    await passes(A, 2);
    expect(groupMember(A.get(id), x79.groupKey), 'out on the owner').toBeFalsy();
    expect(groupMember(N.get(id), x79.groupKey), 'MEASURED round 298: the leaver seated on the newcomer alone').toBeFalsy();
    chain.clock += 86_400;
    for (const R of [A, W, H, N]) await passes(R, 2);
    await A.remove(id, v77.groupKey);
    for (const R of [A, W, H, N]) await passes(R, 3);
    expect([currentGroupEpoch(N.get(id)).generation, hex(currentGroupEpoch(N.get(id)).key)], 'one key').toEqual([currentGroupEpoch(A.get(id)).generation, hex(currentGroupEpoch(A.get(id)).key)]);
  }, 240_000);

  it('ROOT-42 (R2.1, round 301): after its base a roster seats nobody — a co-admin\'s roster naming an admin that left seats it on no device, a newcomer whose base settled the leave included (MEASURED round 299, G5-346; round 300, G5-348)', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, candidateOf, passes, chain } = await world();
    await A.setAdmins(id, [room.self, wKey, hKey]);
    for (const R of [A, W, H]) await passes(R, 2);
    chain.clock += 16 * 86_400;
    for (const R of [A, W, H]) await passes(R, 2);
    await H.leave(id);
    await passes(H, 1);
    await passes(A, 2);
    await passes(W, 2);
    expect(groupMember(A.get(id), hKey), 'out on the owner').toBeFalsy();
    await W.ensureSnapshot(id);
    const N = deviceFor(identityFor(0x82));
    await N.adopt(W.secretFor(id));
    await W.admit(id, [await candidateOf(0x82)]);
    await passes(W, 2);
    await passes(N, 3);
    expect(groupMember(N.get(id), hKey), 'its base settled the leave').toBeFalsy();
    const h74 = await candidateOf(0x74);
    const { signature: _s, ...seat } = h74 as any;
    const roster = (asOfAhead: boolean) => {
      const asOf = Object.fromEntries(Object.entries(N.get(id).baseAsOf ?? {}).map(([lane, at]: any) => [lane, asOfAhead ? { ...at, seq: Number(at.seq) + 50 } : { ...at, seq: 0, epoch: Number(at.epoch) - 2 }]));
      const at = chain.clock + 300;
      return { kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: wKey, generation: 0, epoch: Math.floor(at / 86_400), seq: 900, parts: 1, createdAt: at, sentAt: at,
        payload: { members: [...W.get(id).members, seat], admins: W.get(id).admins, owner: room.self, sentAt: at, asOf } };
    };
    for (const ahead of [true, false]) {
      const onOwner = Boolean(groupMember(foldGroupRows(A.get(id), [roster(ahead)]).record, hKey));
      const onNewcomer = Boolean(groupMember(foldGroupRows(N.get(id), [roster(ahead)]).record, hKey));
      expect([onOwner, onNewcomer], ahead ? 'MEASURED round 299: read past the leave — seated on the newcomer alone' : 'written before it').toEqual([false, false]);
    }
  }, 240_000);

  it('ROOT-43 (R6.2): a roster lane\'s leave of a key not seated is logged — the owner\'s roster over a pass from before an admin\'s leave seats the leaver on no device, a newcomer from another admin\'s card included (MEASURED round 299, G5-347, G1-350)', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, candidateOf, passes, chain } = await world();
    const v77 = await candidateOf(0x77);
    await A.admit(id, [v77]);
    await A.setAdmins(id, [room.self, wKey, hKey]);
    for (const R of [A, W, H]) await passes(R, 2);
    chain.clock += 16 * 86_400;
    for (const R of [A, W, H]) await passes(R, 2);
    await H.leave(id);
    await passes(H, 1);
    await passes(W, 2);
    await W.ensureSnapshot(id);
    const N = deviceFor(identityFor(0x82));
    await N.adopt(W.secretFor(id));
    await W.admit(id, [await candidateOf(0x82)]);
    await passes(W, 2);
    await passes(N, 3);
    await A.ensureSnapshot(id);
    expect(hex(A.get(id).snapshot.admin), 'the owner\'s own roster').toBe(hex(room.self));
    for (const R of [A, W, N]) await passes(R, 3);
    for (const R of [A, W, N]) await passes(R, 2);
    const seats = (R: any) => [Boolean(groupMember(R.get(id), hKey)), R.get(id).admins.map(hex).includes(hex(hKey))];
    expect(seats(N), 'MEASURED round 299: the leaver seated and an admin on the newcomer alone').toEqual(seats(A));
    expect(seats(W), 'one room').toEqual(seats(A));
    expect(seats(A)[0], 'out').toBe(false);
    chain.clock += 86_400;
    for (const R of [A, W, N]) await passes(R, 2);
    await A.remove(id, v77.groupKey);
    for (const R of [A, W, N]) await passes(R, 3);
    expect([currentGroupEpoch(N.get(id)).generation, hex(currentGroupEpoch(N.get(id)).key)], 'one key').toEqual([currentGroupEpoch(A.get(id)).generation, hex(currentGroupEpoch(A.get(id)).key)]);
  }, 240_000);

  it('ROOT-44 (R2.2, round 301): the owner\'s admins row over a view from before an admin\'s leave names only the seated — the leaver an admin on no device, a newcomer whose base settled the leave included (MEASURED round 299, G1-350; round 300, G1-351)', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, candidateOf, passes, chain } = await world();
    const v77 = await candidateOf(0x77);
    await A.admit(id, [v77]);
    await A.setAdmins(id, [room.self, wKey, hKey]);
    for (const R of [A, W, H]) await passes(R, 2);
    chain.clock += 16 * 86_400;
    for (const R of [A, W, H]) await passes(R, 2);
    await H.leave(id);
    await passes(H, 1);
    await passes(W, 2);
    await W.ensureSnapshot(id);
    const N = deviceFor(identityFor(0x82));
    await N.adopt(W.secretFor(id));
    await W.admit(id, [await candidateOf(0x82)]);
    await passes(W, 2);
    await passes(N, 3);
    await A.setAdmins(id, [room.self, wKey, hKey, v77.groupKey]);
    for (const R of [A, W, N]) await passes(R, 2);
    await A.ensureSnapshot(id);
    for (const R of [A, W, N]) await passes(R, 3);
    const admins = (R: any) => R.get(id).admins.map(hex).sort();
    expect(admins(N), 'MEASURED round 299: the newcomer apart').toEqual(admins(A));
    expect(admins(W), 'one admin list').toEqual(admins(A));
    expect(admins(A), 'the leaver no admin; the one named an admin').toEqual([hex(room.self), hex(wKey), hex(v77.groupKey)].sort());
    expect(groupMember(N.get(id), hKey), 'H74 no member').toBeFalsy();
  }, 240_000);

  it('ROOT-45 (R6.4, R2.4): no roster a card can point at while a row of this device\'s is in flight — and an admission taken back is taken back whole, whatever its own roster names (MEASURED round 301, G1-354)', async () => {
    const { A, id, candidateOf, passes, chain } = await world();
    chain.clock += 16 * 86_400;
    await passes(A, 2);
    expect(A.snapshotPlan(id), 'stale: a roster to write').not.toBeNull();
    const stray = await candidateOf(0x8c);
    await A.admit(id, [stray]);
    await expect(A.ensureSnapshot(id), 'its admission not read back yet').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await passes(A, 2);
    expect((A.get(id).pendingControl ?? []).length, 'read back').toBe(0);
    await A.ensureSnapshot(id);
    expect(A.snapshotPlan(id), 'written').toBeNull();
  }, 240_000);

  it('ROOT-46 (R2.1, round 304 — G5-356): a restore with no roster to start from takes no co-admin\'s roster nobody chose — it waits; the owner\'s roster is its base, whole', async () => {
    const { W, H, id, room, wKey, hKey, deviceFor, chain } = await world();
    const bare: any = groupRecoveryEntry({ ...H.get(id), snapshot: null });
    const R = deviceFor(identityFor(0x74));
    await R.adopt(groupsRecoverySecret(bare));
    const restore = R.get(id);
    expect([restore.awaitingBase, restore.rosterUnread], 'no base yet').toEqual([true, true]);
    const held = W.get(id);
    const at = chain.clock;
    const rosterOf = (writer: Uint8Array, extra: any, t: number) => ({ kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: writer, generation: Number(held.generation ?? 0),
      epoch: Math.floor(at / 86_400), seq: 900 + t, parts: 1, createdAt: at + t, sentAt: at + t,
      payload: { members: held.members, admins: [room.self, wKey], owner: room.self, asOf: {}, sentAt: at + t, ...extra } });
    const coRoster = rosterOf(wKey, { admins: [room.self, wKey, hKey], entryFee: '7', muted: [hKey] }, 0);
    const waiting = foldGroupRows(restore, [coRoster]).record;
    expect([Array.isArray(waiting.baseAt), waiting.awaitingBase, waiting.rosterUnread, waiting.entryFee ?? null], 'no base: it waits')
      .toEqual([false, true, true, restore.entryFee ?? null]);
    const ownersRoster = rosterOf(room.self, { entryFee: '9', muted: [hKey] }, 10);
    const based = foldGroupRows(waiting, [coRoster, ownersRoster]).record;
    expect([based.baseAt?.[0], Boolean(groupMember(based, wKey)), based.admins.map(hex).sort(), based.entryFee, (based.muted ?? []).map(hex)], 'the owner\'s word')
      .toEqual([at + 10, true, [hex(room.self), hex(wKey)].sort(), '9', [hex(hKey)]]);
  }, 180_000);

  it('ROOT-47 (R2.1, rounds 303–304 — G5-353, G5-351, G1-365): a restore whose base is its own key\'s roster keeps its entry\'s owner, admins and price, takes the owner\'s admins row older than it first, and its mutes; and no roster of its own before a base', async () => {
    const { A, W, H, id, room, wKey, hKey, deviceFor, chain } = await world();
    const bare: any = groupRecoveryEntry({ ...W.get(id), snapshot: null });
    const R = deviceFor(identityFor(0x72));
    await R.adopt(groupsRecoverySecret(bare));
    const restore = R.get(id);
    expect([restore.awaitingBase, restore.rosterUnread, restore.admins.map(hex).sort()], 'the entry\'s admins').toEqual([true, true, [hex(room.self), hex(wKey)].sort()]);
    const held = A.get(id);
    const at = chain.clock;
    const epoch = Math.floor(at / 86_400);
    const ownersRow = { kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: room.self, generation: Number(held.generation ?? 0), epoch, seq: 800, parts: 1,
      createdAt: at - 60, sentAt: at - 60, payload: { admins: [room.self, wKey, hKey], owner: room.self, sentAt: at - 60 } };
    const ownRoster = { kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: wKey, generation: Number(held.generation ?? 0), epoch, seq: 900, parts: 1,
      createdAt: at, sentAt: at, payload: { members: held.members, admins: [room.self, wKey], owner: room.self, muted: [hKey], entryFee: '7',
        asOf: { [hex(room.self)]: { epoch, seq: 800, g: Number(held.generation ?? 0) } }, sentAt: at } };
    expect(applyGroupRows(restore, [ownRoster]).record.rosterUnread, 'no base: still not read').toBe(true);
    const based = foldGroupRows(restore, [ownersRow, ownRoster]).record;
    expect([based.baseAt?.[0], Boolean(groupMember(based, hKey))], 'its own roster its base').toEqual([at, true]);
    expect([isGroupAdmin(based, hKey), based.entryFee ?? null], 'the owner\'s row before it; its entry\'s price').toEqual([true, restore.entryFee ?? null]);
    expect((foldGroupRows(restore, [ownRoster]).record.muted ?? []).map(hex), 'its own roster\'s mute').toEqual([hex(hKey)]);
  }, 180_000);

  it('ROOT-48 (R2.1, rounds 303–304 — G1-360): a newcomer whose card\'s roster never landed takes, its pointer dropped, its card writer\'s roster it read while the pointer was unmet — folded alone as its base, its writer an admin by the newcomer\'s word, the rows read since folded again on top', async () => {
    const { A, W, id, room, wKey, hKey, deviceFor, chain } = await world();
    const N = deviceFor(identityFor(0x7a));
    await N.adopt(W.secretFor(id));
    const card = N.get(id);
    const held = W.get(id);
    const at = chain.clock;
    const epoch = Math.floor(at / 86_400);
    const g = Number(held.generation ?? 0);
    const unmet = { ...card, snapshot: { epoch, generation: g, admin: wKey, seq: 999, parts: 1 }, snapshotApplied: false };
    const coRoster = { kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: wKey, generation: g, epoch: epoch - 1, seq: 900, parts: 1, createdAt: at - 86_400, sentAt: at - 86_400,
      payload: { members: held.members, admins: [room.self, wKey], owner: room.self, asOf: {}, sentAt: at - 86_400 } };
    const ownersRow = { kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: room.self, generation: g, epoch, seq: 950, parts: 1, createdAt: at - 60, sentAt: at - 60,
      payload: { admins: [room.self, wKey], owner: room.self, sentAt: at - 60 } };
    const read = foldGroupRows(unmet, [coRoster, ownersRow]).record;
    expect([Array.isArray(read.baseAt), Boolean(groupMember(read, hKey))], 'its pointer unmet: no base, the roster seats nobody').toEqual([false, false]);
    const based = foldGroupRows({ ...read, snapshotApplied: true, awaitingBase: true }, [coRoster]).record;
    expect([Array.isArray(based.baseAt), Boolean(groupMember(based, hKey)), isGroupAdmin(based, wKey)], 'its base: the room, its writer an admin').toEqual([true, true, true]);
  }, 180_000);

  it('ROOT-49 (R2.1, round 304 — G5-355): a restore whose entry is from before a handover counts the handover it reads — the new owner\'s roster its base, the new owner its owner', async () => {
    const { A, W, H, id, room, wKey, deviceFor, passes, chain } = await world();
    const bare: any = groupRecoveryEntry({ ...H.get(id), snapshot: null });
    await A.transferOwnership(id, wKey);
    await passes(A, 2);
    await passes(W, 2);
    chain.clock += 16 * 86_400;
    await passes(W, 2);
    await W.ensureSnapshot(id);
    await passes(W, 2);
    const R = deviceFor(identityFor(0x74));
    await R.adopt(groupsRecoverySecret(bare));
    expect(hex(R.get(id).owner), 'its entry: the former owner').toBe(hex(room.self));
    await passes(R, 3);
    const restored = R.get(id);
    expect([Array.isArray(restored.baseAt), hex(restored.owner)], 'the new owner\'s roster its base; the new owner').toEqual([true, hex(wKey)]);
  }, 240_000);

  it('ROOT-50 (R2.1, round 304): a backup entry with no pointer of the owner\'s points at the latest roster of its generation this device\'s own fold said the same as — never at one that says otherwise', async () => {
    const { H, id, room, wKey, chain } = await world();
    const held = { ...H.get(id), snapshot: null };
    expect(Array.isArray(held.baseAt), 'a device with a base').toBe(true);
    const at = chain.clock;
    const rosterOf = (members: any[], seq: number, asOf: any = groupRosterAsOf(held)) => ({ kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: wKey, generation: Number(held.generation ?? 0),
      epoch: Math.floor(at / 86_400), seq, parts: 1, createdAt: at + seq, sentAt: at + seq,
      payload: { members, admins: held.admins, owner: held.owner, asOf, sentAt: at + seq, ...(held.entryFee ? { entryFee: held.entryFee } : {}), ...(held.muted?.length ? { muted: held.muted } : {}) } });
    const same = foldGroupRows(held, [rosterOf(held.members, 900)]).record;
    const entry: any = groupRecoveryEntry(same);
    expect([entry.s?.a, entry.s?.q], 'the agreed roster').toEqual([hex(wKey), 900]);
    const gen = Number(held.generation ?? 0);
    const own: Record<string, [number, number]> = {};
    for (const src of [held.rosterSeen ?? {}, held.baseAsOf ?? {}]) {
      for (const [lane, at] of Object.entries(src as Record<string, any>)) {
        if (Number(at?.g ?? 0) !== gen) continue;
        const was = own[lane];
        if (!was || was[0] < Number(at.epoch) || (was[0] === Number(at.epoch) && was[1] < Number(at.seq))) own[lane] = [Number(at.epoch), Number(at.seq)];
      }
    }
    expect(Object.keys(own).length, 'the device read lanes of its generation').toBeGreaterThan(0);
    expect(entry.s?.v, 'the agreed pointer carries the device\'s own reads').toEqual(own);
    const short = foldGroupRows(held, [rosterOf(held.members, 899, {})]).record;
    const shortEntry: any = groupRecoveryEntry(short);
    expect([shortEntry.s?.q, shortEntry.s?.v], 'an empty asOf agreed, the reads the device\'s').toEqual([899, own]);
    const restored: any = groupsRecoverySecret(shortEntry).snapshot;
    expect(restored.reads, 'the restore\'s base reads').toEqual(Object.fromEntries(Object.entries(own).map(([lane, [epoch, seq]]) => [lane, { epoch, seq, g: gen }])));
    const other = foldGroupRows(held, [rosterOf(held.members.filter((m: any) => hex(m.groupKey) !== hex(room.self)), 901)]).record;
    expect(groupRecoveryEntry(other)!.s ?? null, 'no pointer').toBeNull();
    const twice = foldGroupRows(held, [rosterOf([held.members[1], ...held.members.slice(1)], 902)]).record;
    expect(groupRecoveryEntry(twice)!.s ?? null, 'a key named twice').toBeNull();
    const wallets = foldGroupRows(held, [rosterOf(held.members.map((m: any, i: number) => (i === 0 ? { ...m, wallet: '0:' + 'ab'.repeat(32) } : m)), 903)]).record;
    expect(groupRecoveryEntry(wallets)!.s ?? null, 'another wallet on a seat').toBeNull();
    const many: any = {};
    for (let i = 0; i < 70; i += 1) many[`0.20833.${'ab'.repeat(32)}.${i + 1}`] = { at: 1_000 + i, excerpt: 'x' };
    const hiding = { ...held, hidden: many };
    const newest = (await import('../web/group-store.mjs')).groupHiddenForRoster(many);
    expect(Object.keys(newest).length, 'a roster carries 64').toBe(64);
    const agreedHidden = foldGroupRows(hiding, [{ ...rosterOf(held.members, 904), payload: { ...rosterOf(held.members, 904).payload, hidden: newest } }]).record;
    expect(groupRecoveryEntry(agreedHidden)!.s?.q ?? null, 'agreed on the newest 64').toBe(904);
  }, 180_000);

  it('ROOT-37 (R6.4): an admins row this device writes leaves no clean read behind it (MEASURED round 295, G1-344)', async () => {
    const { A, id, room, wKey, passes, chain } = await world();
    chain.clock += 16 * 86_400;
    await passes(A, 3);
    expect(A.snapshotPlan(id), 'stale: its invite writes one').not.toBeNull();
    await A.setAdmins(id, [room.self]);
    await expect(A.ensureSnapshot(id), 'no pass since the admins row').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await passes(A, 1);
    await A.ensureSnapshot(id);
    expect(A.snapshotPlan(id), 'a pass read since: written').toBeNull();
    chain.clock += 16 * 86_400;
    await passes(A, 2);
    expect(A.snapshotPlan(id), 'stale again').not.toBeNull();
    (chain as any).onStates = () => A.setAdmins(id, [room.self, wKey]);
    await passes(A, 1);
    expect((chain as any).onStates, 'the admins row written inside the pass\'s read').toBeNull();
    expect(A.get(id).admins.map(hex), 'W72 named again').toContain(hex(wKey));
    await expect(A.ensureSnapshot(id), 'its read began before the admins row').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await passes(A, 1);
    await A.ensureSnapshot(id);
    expect(A.snapshotPlan(id), 'a pass read since: written').toBeNull();
  }, 240_000);

  it('ROOT-36 (R6.4): a roster a card can point at is written only over a read that came back clean (MEASURED round 293, G1-341, G5-339)', async () => {
    const { A, W, id, room, wKey, deviceFor, passes, chain, wStore } = await world();
    chain.clock += 16 * 86_400;
    await passes(A, 3);
    await passes(W, 3);
    expect(W.snapshotPlan(id), 'stale: its invite writes one').not.toBeNull();
    await A.setAdmins(id, [room.self, wKey]);
    await passes(A);
    (chain as any).decline = true;
    await passes(W, 1);
    (chain as any).decline = false;
    await expect(W.ensureSnapshot(id), 'its last pass not clean').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await passes(W, 1);
    await W.ensureSnapshot(id);
    expect(W.snapshotPlan(id), 'over a clean read: written').toBeNull();
    chain.clock += 16 * 86_400;
    await passes(W, 2);
    expect(W.snapshotPlan(id), 'stale again').not.toBeNull();
    const again = deviceFor(identityFor(0x72), wStore);
    await again.load();
    await expect(again.ensureSnapshot(id), 'no pass of this session yet').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    (chain as any).throwStates = true;
    chain.clock += 12;
    await again.sync({ deliver: async () => true });
    (chain as any).throwStates = false;
    await expect(again.ensureSnapshot(id), 'its first pass threw').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    (chain as any).throwStates = true;
    await passes(W, 1);
    (chain as any).throwStates = false;
    await expect(W.ensureSnapshot(id), 'its last pass threw').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await passes(W, 1);
    await W.ensureSnapshot(id);
    expect(W.snapshotPlan(id), 'over a clean read: written').toBeNull();
  }, 300_000);

  it('ROOT-16c (R4.1): the owner\'s key change\'s roster is no pointer and no base on any device — its other app\'s, a co-admin\'s: the mark on the wire (MEASURED round 286, G1-327)', async () => {
    const { A, W, id, owner, hKey, deviceFor, candidateOf, passes } = await world();
    const x = await candidateOf(0x75);
    await A.admit(id, [x]);
    await passes(A);
    const B = deviceFor(owner);
    await B.adopt(groupsRecoverySecret(groupRecoveryEntry(A.get(id))));
    await passes(B, 3);
    await A.remove(id, hKey);
    await passes(A, 3);
    const kc = A.get(id).snapshot;
    expect(kc.kc, 'the key change\'s own roster').toBe(true);
    const atKc = (s: any) => Boolean(s?.admin && hex(s.admin) === hex(kc.admin) && Number(s.generation) === Number(kc.generation) && Number(s.epoch) === Number(kc.epoch) && Number(s.seq) === Number(kc.seq));
    for (const [name, device] of [['its other app', B], ['a co-admin', W]] as const) {
      await passes(device, 3);
      expect(Number(device.get(id).epochs.at(-1).generation), `${name}: on the new key`).toBe(Number(kc.generation));
      expect(atKc(device.get(id).snapshot), `${name}: no pointer at it`).toBe(false);
      expect(device.snapshotPlan(id), `${name}: not fresh`).not.toBeNull();
      const entry: any = groupRecoveryEntry(device.get(id));
      expect(Boolean(entry?.s && entry.s.a === hex(kc.admin) && Number(entry.n) === Number(kc.generation) && entry.s.e === kc.epoch && entry.s.q === kc.seq), `${name}: no entry at it`).toBe(false);
    }
    await W.remove(id, x.groupKey);
    await passes(W, 3);
    for (const [name, device] of [['its other app', B], ['the co-admin', W]] as const) {
      await passes(device, 3);
      expect(Number(device.get(id).epochs.at(-1).generation), `${name}: on the next key`).toBe(Number(kc.generation) + 1);
      const entry: any = groupRecoveryEntry(device.get(id));
      expect(Boolean(entry?.s && entry.s.a === hex(kc.admin) && Number(entry.n) === Number(kc.generation) && entry.s.e === kc.epoch && entry.s.q === kc.seq), `${name}: no base at it`).toBe(false);
    }
  }, 300_000);

  it('ROOT-06 (R10.1): a legacy room — an id without the mark — keeps its card\'s word, as 1.5.28', async () => {
    const record = createGroupRecord({ founding: { groupId: bytes(0x61), key: bytes(0x62), epoch: 20_833, generation: 0 }, self: bytes(0x09), members: [], admins: [], openedAt: 1 });
    expect(isRootedGroupId(record.groupId)).toBe(false);
    expect(groupRootKeys(record), 'no chain').toBeNull();
  });
});
