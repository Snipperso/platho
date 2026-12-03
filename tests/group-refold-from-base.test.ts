import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  adoptGroupGeneration, advanceGroupWindow, applyGroupRows, asGroupBaseRow, controlOrder, createGroupRecord, currentGroupEpoch, foldGroupRows, groupBaseFromSnapshot, groupEverAdmins,
  groupNextGeneration, groupRekeyOf, markGroupEpochsRead, notePendingGroupInvite, settleGroupRekeyEnvelopes, pendingGroupRekeys, markGroupRekeyBad,
  groupRekeyNeed,
  groupRecoveryEntry, groupRosterAsOf, GROUP_CONTROL_ABANDON_S, GROUP_CONTROL_LOG_MAX, GROUP_CONTROL_LOG_MAX_MEMBERS, GROUP_HIDDEN_MAX, isGroupMuted, memberForLog,
  notePendingControl, noteGroupCandidate, noteGroupCandidateAsked, groupCandidateAskedAt, declineGroupCandidate, parseGroupCandidate, parseGroupRecord, serializeGroupCandidate, serializeGroupRecord, settlePendingControl,
} from '../web/group-store.mjs';
import { decodeGroupPayload, encodeGroupLeave, encodeGroupRemove, encodeGroupRoster, GROUP_KIND } from '../web/group-protocol.mjs';
import { groupPinsForRoster, groupRemovedAt, groupsRecoveryIsStale, groupsRecoverySecret, GROUP_MEMBERS_MAX, keepEarlierGenerations, foldGroupRowsAgainIfLate, dropGroupGeneration, groupAdmittedAt, groupLeaveReadGenerations } from '../web/group-store.mjs';
import { createHash } from 'node:crypto';
import { groupEpochFromSeconds, groupMemberPublicKey, groupMemberSeed } from '../web/crypto/group-lane.mjs';
import { code } from './helpers/source';
import { x25519 } from '../web/vendor/@noble/curves/ed25519.js';
import { ml_kem768 } from '../web/vendor/@noble/post-quantum/ml-kem.js';


const groupId = new Uint8Array(32).fill(0x31);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const keyOf = async (fill: number) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: new Uint8Array(32).fill(fill), groupId }));
const member = (groupKey: Uint8Array, fill = 0x41) => ({
  groupKey, wallet: `0:${hex(groupKey)}`, keyId: null, name: null,
  x25519PublicKey: new Uint8Array(32).fill(fill), mlKem768PublicKey: new Uint8Array(1184).fill(fill),
});
const seated = (record: any, key: Uint8Array) => record.members.some((m: any) => hex(m.groupKey) === hex(key));
const pointsAt = (record: any) => (record.snapshot?.admin instanceof Uint8Array ? hex(record.snapshot.admin) : null);
const isAdmin = (record: any, key: Uint8Array) => record.admins.some((a: Uint8Array) => hex(a) === hex(key));
const roundTrip = (record: any) => parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord(record))));
const controlRowsOf = (record: any) => (record.controlRows ?? []).filter((s: any) => Number(s.kind) === GROUP_KIND.REMOVE);
const envelopeFor = (generation: number, fill = 0x55) => { const env = new Uint8Array(96).fill(fill); env.set([0x50, 0x47, 0x52, 0x31], 0); new DataView(env.buffer).setUint32(4, generation); return env; };

async function room() {
  const [owner, coadmin, self, guest, other] = [await keyOf(0x71), await keyOf(0x72), await keyOf(0x73), await keyOf(0x74), await keyOf(0x75)];
  const seqs = new Map<string, number>();
  const row = (kind: number, sender: Uint8Array, payload: any, at: number, extra: any = {}) => {
    const seq = (seqs.get(hex(sender)) ?? 0) + 1;
    seqs.set(hex(sender), seq);
    return { kind, senderGroupKey: sender, payload: { ...payload, sentAt: at }, createdAt: at, epoch: 20_400, seq, generation: 0, roster: true, ...extra };
  };
  const start = (admins: Uint8Array[], extra: any = {}) => createGroupRecord({
    founding: { groupId, key: new Uint8Array(32).fill(1), epoch: 20_400, generation: 0 },
    self: extra.self ?? self, members: [member(owner), member(coadmin), member(self), ...(extra.members ?? [])], admins, owner, openedAt: 1_700,
  });
  const fold = (record: any, ...reads: any[][]) => reads.reduce((held, rows) => foldGroupRows(held, rows).record, record);
  const before = (record: any, ...reads: any[][]) => reads.reduce((held, rows) => applyGroupRows(held, rows).record, record);
  const foldBase = (record: any, rows: any[]) => {
    const { foldingBase: _folding, ...held } = foldGroupRows(asGroupBaseRow(record, rows.find((r: any) => Number(r.kind) === GROUP_KIND.ROSTER)), rows).record as any;
    return held;
  };
  return { owner, coadmin, self, guest, other, row, start, fold, before, foldBase };
}

describe('the membership, folded again from its base', () => {
  it('GRFB-01: an admin\'s admission read before the row that appointed them is folded once that row is read', async () => {
    const { owner, coadmin, guest, row, start, fold, before } = await room();
    const appoint = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin], owner: null }, 1_000);
    const admitGuest = row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x44)] }, 2_000);
    expect(seated(before(start([owner]), [admitGuest], [appoint]), guest), 'before: refused at its first fold and never looked at again').toBe(false);
    const record = fold(start([owner]), [admitGuest], [appoint]);
    expect(seated(record, guest)).toBe(true);
    expect(isAdmin(record, coadmin)).toBe(true);
    const restarted = foldGroupRows(roundTrip(foldGroupRows(start([owner]), [admitGuest]).record), [appoint]).record;
    const seat = restarted.members.find((m: any) => hex(m.groupKey) === hex(guest));
    expect(seat?.x25519PublicKey).toEqual(new Uint8Array(32).fill(0x44));
    expect(seat?.mlKem768PublicKey).toEqual(new Uint8Array(1184).fill(0x44));
  });

  it('GRFB-02: a removal by an admin demoted before it is refused, whichever row is read first', async () => {
    const { owner, coadmin, guest, row, start, fold, before } = await room();
    const demote = row(GROUP_KIND.ADMIN, owner, { admins: [owner], owner: null }, 1_000);
    const removeGuest = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: null }, 2_000);
    const withGuest = () => start([owner, coadmin], { members: [member(guest)] });
    expect(seated(before(withGuest(), [removeGuest], [demote]), guest), 'before: the demoted admin\'s removal stood').toBe(false);
    for (const reads of [[[removeGuest], [demote]], [[demote], [removeGuest]], [[demote, removeGuest]]]) {
      const record = fold(withGuest(), ...reads);
      expect(seated(record, guest)).toBe(true);
      expect(isAdmin(record, coadmin)).toBe(false);
    }
  });

  it('GRFB-03: a mute read before the admission of the person it names stands', async () => {
    const { owner, coadmin, guest, row, start, fold, before } = await room();
    const admitGuest = row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 2_000);
    const muteGuest = row(GROUP_KIND.MUTE, owner, { groupKey: guest, lift: false }, 3_000);
    expect(isGroupMuted(before(start([owner, coadmin]), [muteGuest], [admitGuest]), guest), 'before: a mute of no member was dropped').toBe(false);
    const record = fold(start([owner, coadmin]), [muteGuest], [admitGuest]);
    expect(seated(record, guest)).toBe(true);
    expect(isGroupMuted(record, guest)).toBe(true);
  });

  it('GRFB-04: a key\'s standing is its latest row in every read order of three', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const rows = [
      row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 2_000),
      row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null }, 3_000),
      row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 4_000),
    ];
    for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0], [2, 0, 1], [0, 2, 1], [1, 0, 2]]) {
      expect(seated(fold(start([owner, coadmin]), ...order.map((i) => [rows[i]])), guest), `order ${order}`).toBe(true);
      expect(seated(fold(start([owner, coadmin]), ...order.slice(0, 2).map((i) => [rows[i]])), guest), `order ${order.slice(0, 2)}`)
        .toBe(order.slice(0, 2).includes(2) || !order.slice(0, 2).includes(1));
    }
  });

  it('GRFB-05: no key pair is kept on a row or in the base — the seat holds it, and the room keeps the pairs of the people it names who hold no seat', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const demote = row(GROUP_KIND.ADMIN, owner, { admins: [owner], owner: null }, 1_000);
    const removeGuest = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: null }, 2_000);
    const admitted = fold(start([owner, coadmin]), [row(GROUP_KIND.ADMIT, owner, { members: [member(guest, 0x44)] }, 500)]);
    const removed = fold(admitted, [removeGuest]);
    expect(seated(removed, guest)).toBe(false);
    expect(JSON.stringify(removed.controlRows) + JSON.stringify(removed.base), 'MEASURED before: every member\'s ML-KEM key on the rows and in the base').not.toContain('44'.repeat(64));
    expect(removed.controlKeys[hex(guest)]?.k, 'the pair of a key the rows name with no seat').toBe('44'.repeat(1184));
    const back = foldGroupRows(roundTrip(removed), [demote]).record;
    expect(back.members.find((m: any) => hex(m.groupKey) === hex(guest))?.mlKem768PublicKey).toEqual(new Uint8Array(1184).fill(0x44));
    expect(back.controlKeys, 'seated again: the seat holds the pair').toEqual({});
    const claim = { ...member(guest, 0x44), mlKem768PublicKey: new Uint8Array(1184).fill(0x46) };
    const after = fold(back, [row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), claim], admins: [owner], owner }, 3_000)]);
    expect(after.members.find((m: any) => hex(m.groupKey) === hex(guest))?.mlKem768PublicKey).toEqual(new Uint8Array(1184).fill(0x44));
  });

  it('GRFB-06: kept rows go into the base past their bound only once the roster was read clean past their day; past twice the bound the oldest go anyway; a row in the base read again brings no fold again', async () => {
    const { owner, guest, row, start } = await room();
    const snapshot = row(GROUP_KIND.ROSTER, owner, { members: [member(owner)], admins: [owner], owner }, 999);
    let record: any = { ...start([owner]), rosterCursor: 20_400 };
    record = foldGroupRows(record, [snapshot]).record;
    const renames = Array.from({ length: GROUP_CONTROL_LOG_MAX + 8 }, (_, i) => row(GROUP_KIND.PROFILE, owner, { name: `room ${i}` }, 1_000 + i * 10));
    for (const rename of renames) record = foldGroupRows(record, [rename]).record;
    expect(record.controlRows, 'MEASURED before: 512 — a restore\'s late row then folded on top of the base').toHaveLength(renames.length + 1);
    record = foldGroupRows({ ...record, rosterCursor: 20_401 }, [row(GROUP_KIND.PROFILE, owner, { name: 'next day' }, 1_000 + renames.length * 10, { epoch: 20_401 })]).record;
    expect(record.controlRows).toHaveLength(GROUP_CONTROL_LOG_MAX);
    expect(record.name).toBe('next day');
    const again = foldGroupRows(record, [snapshot]);
    expect(again.refolded, 'MEASURED before: a fold again from the base, twice a pass, for the rest of the day').toBe(false);
    expect(again.record.controlRows).toHaveLength(GROUP_CONTROL_LOG_MAX);
    let flood: any = { ...start([owner]), rosterCursor: 20_400 };
    for (let i = 0; i < 2 * GROUP_CONTROL_LOG_MAX + 5; i += 1) flood = foldGroupRows(flood, [row(GROUP_KIND.PROFILE, owner, { name: `flood ${i}` }, 50_000 + i)]).record;
    expect(flood.controlRows.length).toBeLessThanOrEqual(2 * GROUP_CONTROL_LOG_MAX);
    const many = await Promise.all(Array.from({ length: 300 }, (_, i) => keyOf(0x10 + (i % 200)).then((k) => member(k))));
    let wide: any = { ...start([owner]), rosterCursor: 20_401 };
    for (let i = 0; i < 8; i += 1) wide = foldGroupRows(wide, [row(GROUP_KIND.ADMIT, owner, { members: [...many, member(guest)] }, 5_000 + i)]).record;
    const named = wide.controlRows.reduce((sum: number, s: any) => sum + (s.payload.members?.length ?? 0), 0);
    expect(named).toBeLessThanOrEqual(GROUP_CONTROL_LOG_MAX_MEMBERS);
    expect(seated(wide, guest)).toBe(true);
  });

  it('GRFB-07: what the device holds of its own is carried through a fold again — the door\'s requests, its own leave, a leave already written', async () => {
    const { owner, coadmin, guest, other, row, start, fold } = await room();
    const first = fold(start([owner, coadmin]), [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 2_000)]);
    const local = { ...first, candidates: [{ groupKey: other, wallet: 'w', name: null, at: 2_100 }], leftAt: 2_200 };
    const again = foldGroupRows(local, [row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 1_500)]);
    expect(again.refolded).toBe(true);
    expect(again.record.candidates.map((c: any) => hex(c.groupKey))).toEqual([hex(other)]);
    expect(again.record.leftAt).toBe(2_200);
    expect(seated(again.record, guest)).toBe(true);
    const ownerDevice = start([owner], { self: owner, members: [member(guest)] });
    const left = fold(ownerDevice, [row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 2_000, { roster: undefined })]);
    expect(left.leavesToAck).toEqual([hex(guest)]);
    const written = fold({ ...left, leavesToAck: [] }, [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null }, 2_300)]);
    const refolded = foldGroupRows(written, [row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 1_500)]);
    expect(refolded.refolded).toBe(true);
    expect(refolded.record.leavesToAck ?? []).toEqual([]);
  });

  it('GRFB-08: a removal\'s envelope — kept while its row is refused, handed on when a fold again accepts it, taken from the pass within it', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const envelope = envelopeFor(1);
    const appoint = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin], owner: null }, 1_000);
    const removeGuest = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 1, envelope }, 2_000);
    const refused = foldGroupRows(start([owner], { members: [member(guest)] }), [removeGuest]);
    expect(refused.rekeys).toEqual([]);
    expect(refused.record.controlRows[0].ok).toBe(false);
    expect(refused.record.controlRows[0].env, 'kept: the row may be accepted by a fold again').toBe(hex(envelope));
    const accepted = foldGroupRows(roundTrip(refused.record), [appoint]);
    expect(accepted.refolded).toBe(true);
    expect(seated(accepted.record, guest)).toBe(false);
    expect(accepted.rekeys.map((r: any) => [r.generation, hex(r.envelope)])).toEqual([[1, hex(envelope)]]);
    expect(accepted.record.controlRows.find((s: any) => s.kind === GROUP_KIND.REMOVE).env, 'kept until taken').toBe(hex(envelope));
    expect(pendingGroupRekeys(accepted.record).map((r: any) => r.generation)).toEqual([1]);
    const taken = settleGroupRekeyEnvelopes(adoptGroupGeneration(accepted.record, { epoch: 20_400, generation: 1, key: new Uint8Array(32).fill(9) }));
    expect(taken.controlRows.find((s: any) => s.kind === GROUP_KIND.REMOVE).env, 'its key taken: not kept').toBeUndefined();
    expect(pendingGroupRekeys(taken)).toEqual([]);
    const refusedHere = markGroupRekeyBad(accepted.record, accepted.record.controlRows.find((s: any) => s.kind === GROUP_KIND.REMOVE).k);
    expect(pendingGroupRekeys(refusedHere), 'a change refused is not offered again').toEqual([]);
    const envelopes = new Map();
    const removeByOwner = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 1, envelope }, 3_000);
    const first = foldGroupRows(start([owner], { members: [member(guest)] }), [removeByOwner], { envelopes });
    expect(first.rekeys).toHaveLength(1);
    expect(first.record.controlRows[0].env, 'kept until its key is taken').toBe(hex(envelope));
    const rename = row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 1_200);
    expect(foldGroupRows(first.record, [rename], { envelopes }).rekeys).toHaveLength(1);
    expect(foldGroupRows(first.record, [rename]).rekeys, 'from the kept row').toHaveLength(1);
    const keptOf = (record: any) => record.controlRows.filter((s: any) => s.env).map((s: any) => s.seq);
    expect(keptOf(fold(start([owner]), [row(GROUP_KIND.REMOVE, coadmin, { groupKey: self, generation: 1, envelope }, 2_000)]))).toEqual([]);
    expect(keptOf(fold(start([owner], { members: [member(guest)] }), [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope }, 2_000)]))).toEqual([]);
    let five: any = start([owner, coadmin], { members: [member(guest)] });
    for (let i = 0; i < 5; i += 1) five = fold(five, [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 1, envelope: envelopeFor(1, 0x60 + i) }, 2_000 + i)]);
    expect(keptOf(five), 'every one not judged yet').toHaveLength(5);
  });

  it('GRFB-09: a record from before the base: the rows its log holds are not folded twice, and its first kept row sets the base', async () => {
    const { owner, guest, row, start } = await room();
    const admitGuest = row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_000);
    const removeGuest = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null }, 2_000);
    const old = applyGroupRows(applyGroupRows(start([owner]), [admitGuest]).record, [removeGuest]).record;
    const again = foldGroupRows(old, [admitGuest]);
    expect(seated(again.record, guest)).toBe(false);
    expect(again.record.controlRows ?? []).toEqual([]);
    const next = foldGroupRows(old, [row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 3_000)]).record;
    expect(next.base.controlLog).toHaveLength(old.controlLog.length);
    expect(next.controlRows).toHaveLength(1);
  });

  it('GRFB-10: every admin since the base has a lane to read — one appointed and demoted between two reads, and one named by an owner handed the room', async () => {
    const { owner, coadmin, guest, other, row, start, fold } = await room();
    const record = fold(start([owner], { members: [member(guest), member(other)] }),
      [row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin], owner: null }, 1_000), row(GROUP_KIND.ADMIN, owner, { admins: [owner], owner: null }, 2_000)],
      [row(GROUP_KIND.ADMIN, coadmin, { admins: [coadmin, other], owner: null }, 2_500)]);
    const ever = (r: any) => groupEverAdmins(r).map(hex).sort();
    expect(record.admins.map(hex)).toEqual([hex(owner)]);
    expect(ever(record)).toEqual([hex(owner), hex(coadmin)].sort());
    const handed = fold(record,
      [row(GROUP_KIND.ADMIN, owner, { admins: [owner, guest], owner: guest }, 3_000)],
      [row(GROUP_KIND.ADMIN, guest, { admins: [guest, other], owner: null }, 4_000)]);
    expect(ever(handed)).toEqual([hex(owner), hex(coadmin), hex(guest), hex(other)].sort());
  });

  it('GRFB-12: a removal read again offers no rekey again — an envelope that would not open is final, one opened is held', async () => {
    const { owner, guest, row, start } = await room();
    const envelope = envelopeFor(1, 0x56);
    const removeGuest = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 1, envelope }, 2_000);
    const first = foldGroupRows(start([owner], { members: [member(guest)] }), [removeGuest]);
    expect(first.rekeys).toHaveLength(1);
    const again = foldGroupRows(first.record, [removeGuest]);
    expect(again.rekeys, 'MEASURED before (13.11 tree): offered again on every read, the cursor held, every write refused').toEqual([]);
    expect(again.refolded).toBe(false);
  });

  it('GRFB-13: the first base is what the chain decided — this device\'s own admission the chain has not shown yet is not in it', async () => {
    const { owner, guest, row, start } = await room();
    const ownerDevice = start([owner], { self: owner });
    const optimistic = notePendingControl({ ...ownerDevice, members: [...ownerDevice.members, member(guest)] }, {
      kind: GROUP_KIND.ADMIT, epoch: 20_400, generation: 0, seq: 1, at: 1_900, members: [memberForLog(member(guest))], revert: {},
    });
    const result = foldGroupRows(optimistic, [row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 2_000)]);
    const folded = result.record;
    expect(result.refolded, 'with a write in flight a fold is a fold again from the base; the runtime puts the write back on top').toBe(true);
    expect(folded.base.members.map((m: any) => m.groupKey.$h), 'MEASURED before: in the base, and back after a refusal').not.toContain(hex(guest));
    expect(folded.base.members.map((m: any) => m.groupKey.$h)).toContain(hex(owner));
  });

  it('GRFB-14: a snapshot applied from its pointer is the base — an older row it had not seen folds on top of it, judged by its admin set', async () => {
    const { owner, coadmin, self, guest, row, fold } = await room();
    const invitee = createGroupRecord({ founding: { groupId, key: new Uint8Array(32).fill(1), epoch: 20_400, generation: 0 }, self, members: [], admins: [owner], owner: null, openedAt: 1_700 });
    const snapshot = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner }, 3_000);
    const based = groupBaseFromSnapshot({ ...foldGroupRows(asGroupBaseRow(invitee, snapshot), [snapshot]).record, snapshotApplied: true }, snapshot);
    const later = row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 4_000);
    const earlier = row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 2_000);
    const after = fold(based, [later], [earlier]);
    expect(seated(after, guest), 'MEASURED before: refused — folded again from a base that knew no owner and one admin').toBe(true);
    expect(after.name).toBe('renamed');
    expect(foldGroupRows(after, [snapshot]).refolded, 'the snapshot read again is the base\'s').toBe(false);
  });

  it('GRFB-15: a control row of a member\'s daily lane other than a leave is nobody\'s, and every admin since the base is one the fold accepted', async () => {
    const { owner, guest, row, start, fold } = await room();
    const keys = await Promise.all(Array.from({ length: 40 }, (_, i) => keyOf(0x20 + i)));
    const junkDaily = row(GROUP_KIND.ADMIN, guest, { admins: keys, owner: null }, 2_000, { roster: undefined });
    const junkRoster = row(GROUP_KIND.ROSTER, guest, { members: [member(guest)], admins: keys, owner: guest }, 2_100);
    const invitee = { ...start([owner], { members: [member(guest)] }), owner: null };
    const after = fold(invitee, [junkDaily], [junkRoster]);
    expect(groupEverAdmins(after).map(hex), 'MEASURED before: every key the junk named, a lane read for each on every pass').toEqual([hex(owner)]);
    expect(after.controlRows.some((s: any) => s.kind === GROUP_KIND.ADMIN), 'not kept').toBe(false);
  });

  it('GRFB-16: a removal a fold again refuses takes back what it did here — this device\'s "left", and a generation adopted from it', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const demote = row(GROUP_KIND.ADMIN, owner, { admins: [owner], owner: null }, 1_000);
    const removed = fold(start([owner, coadmin]), [row(GROUP_KIND.REMOVE, coadmin, { groupKey: self, generation: 1, envelope: new Uint8Array(12) }, 2_000)]);
    expect(removed.leftAt).toBeTruthy();
    const back = foldGroupRows(removed, [demote]).record;
    expect(back.leftAt ?? null, 'MEASURED before: "left" for good, seated everywhere else').toBeNull();
    expect(seated(back, self)).toBe(true);
    const removeGuest = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 1, envelope: null }, 2_100);
    let held = fold(start([owner, coadmin], { members: [member(guest)] }), [removeGuest]);
    held = adoptGroupGeneration(held, { epoch: 20_400, generation: 1, key: new Uint8Array(32).fill(9), stamp: controlOrder(removeGuest) });
    held = { ...held, rekeyKeys: { 1: { key: 'ab'.repeat(32), epoch: 20_400 } } };
    expect(currentGroupEpoch(held).generation).toBe(1);
    const taken = foldGroupRows(held, [demote]).record;
    expect(currentGroupEpoch(taken).generation, 'MEASURED before: 1, alone with the demoted admin').toBe(0);
    expect(seated(taken, guest)).toBe(true);
    expect(taken.rekeyKeys?.['1'] ?? null).toBeNull();
    expect(groupLeaveReadGenerations(taken, 20_401).map((g: any) => g.generation)).toEqual([0]);
  });

  it('GRFB-17: this device\'s own mute read back is the mute it is — a snapshot that had not seen it does not take it back', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const mine = { ...start([owner, coadmin], { self: coadmin, members: [member(guest)] }), muted: [guest] };
    const read = fold(mine, [row(GROUP_KIND.MUTE, coadmin, { groupKey: guest, lift: false }, 2_000)]);
    expect(read.controlLog.find((e: any) => e.kind === GROUP_KIND.MUTE)?.noop ?? false, 'MEASURED before: a noop, never replayed').toBe(false);
    const stale = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(guest)], admins: [owner, coadmin], owner, muted: [], asOf: {} }, 2_500);
    expect(isGroupMuted(fold(read, [stale]), guest), 'MEASURED before: unmuted here, and by this device\'s next snapshot everywhere').toBe(true);
  });

  it('GRFB-18: the backup names what the chain showed — not a generation of this device\'s own claim, not a snapshot still in flight', async () => {
    const { owner, start } = await room();
    let claimed: any = adoptGroupGeneration(start([owner], { self: owner }), { epoch: 20_401, generation: 1, key: new Uint8Array(32).fill(7), speculative: true });
    claimed = notePendingControl({ ...claimed, snapshot: { epoch: 20_401, generation: 1, admin: owner, seq: 1, parts: 1, at: 0 } }, { kind: GROUP_KIND.ROSTER, epoch: 20_401, generation: 1, seq: 1, at: 0, revert: {} });
    const entry: any = groupRecoveryEntry(claimed);
    expect(entry.n, 'MEASURED before: 1 — a restore in the window was a room of its own').toBe(0);
    expect(entry.s ?? null).toBeNull();
    const shown: any = adoptGroupGeneration({ ...claimed, pendingControl: [] }, { epoch: 20_401, generation: 1, key: new Uint8Array(32).fill(7), stamp: [1, 0, 'aa', 1] });
    expect(groupRecoveryEntry(shown)).toMatchObject({ n: 1, s: { e: 20_401, q: 1 } });
    const inFlight = notePendingControl({ ...start([owner], { self: owner }), snapshot: { epoch: 20_400, generation: 0, admin: owner, seq: 3, parts: 1, at: 0 } },
      { kind: GROUP_KIND.ROSTER, epoch: 20_400, generation: 0, seq: 3, at: 0, revert: {} });
    expect((groupRecoveryEntry(inFlight) as any).s ?? null, 'MEASURED before: a pointer at a roster that may never land').toBeNull();
    expect((groupRecoveryEntry({ ...inFlight, pendingControl: [] }) as any).s).toMatchObject({ e: 20_400, q: 3 });
  });

  it('GRFB-19: a leave written into the roster lane that never landed is owed again', async () => {
    const { owner, guest, start } = await room();
    const ownerDevice = notePendingControl({ ...start([owner], { self: owner }), leavesToAck: [] }, {
      kind: GROUP_KIND.REMOVE, epoch: 20_400, generation: 0, seq: 5, at: 0, victim: null, victimWasAdmin: false, rekey: null, ackOf: hex(guest), revert: { removals: {} },
    });
    const { record, reverted } = settlePendingControl(ownerDevice, { rosterRows: [], cleanLanes: ['0.20400'], nowSec: GROUP_CONTROL_ABANDON_S + 10 });
    expect(reverted).toHaveLength(1);
    expect(record.leavesToAck, 'MEASURED before: dropped at the broadcast, never written, the leaver seated again on a restore').toEqual([hex(guest)]);
  });

  it('GRFB-20: an own row read back that the fold refused is taken back — not confirmed by its presence', async () => {
    const { owner, coadmin, guest, row, start } = await room();
    const mine = notePendingControl({ ...start([owner, coadmin], { self: coadmin, members: [member(guest)] }) }, {
      kind: GROUP_KIND.REMOVE, epoch: 20_400, generation: 0, seq: 1, at: 2_000, victim: memberForLog(member(guest)), victimWasAdmin: false, rekey: null, revert: { removals: {} },
    });
    const optimistic = { ...mine, members: mine.members.filter((m: any) => hex(m.groupKey) !== hex(guest)) };
    const demote = row(GROUP_KIND.ADMIN, owner, { admins: [owner], owner: null }, 1_000);
    const own = { ...row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: null }, 2_000), seq: 1 };
    const folded = foldGroupRows(optimistic, [demote, own]).record;
    const { record, reverted } = settlePendingControl(folded, { rosterRows: [demote, own], cleanLanes: ['0.20400'], nowSec: 2_100 });
    expect(reverted.map((e: any) => e.kind), 'MEASURED before: confirmed by its row\'s presence, standing on this device alone').toEqual([GROUP_KIND.REMOVE]);
    expect(record.lastControlFailure?.refused, 'landed and refused — not "did not reach the chain"').toBe(true);
    expect(seated(record, guest)).toBe(true);
  });

  it('GRFB-21: a snapshot\'s maps are kept as the fold takes them, and past twice the bound the refused rows go first', async () => {
    const { owner, coadmin, guest, row, start } = await room();
    const hidden = Object.fromEntries(Array.from({ length: 3 * GROUP_HIDDEN_MAX }, (_, i) => [`20400.0.${'ab'.repeat(32)}.${i + 1}`, { at: i + 1, excerpt: 'x' }]));
    const bulky = row(GROUP_KIND.ROSTER, coadmin, { members: [member(coadmin)], admins: [coadmin], owner: null, hidden }, 2_000);
    const kept = foldGroupRows(start([owner]), [bulky]).record;
    expect(Object.keys(kept.controlRows[0].payload.hidden), 'MEASURED before: 1,536 entries kept whole').toHaveLength(GROUP_HIDDEN_MAX);
    let record: any = { ...start([owner]), rosterCursor: 20_400 };
    record = foldGroupRows(record, [row(GROUP_KIND.PROFILE, owner, { name: 'kept' }, 1_000)]).record;
    for (let i = 0; i < 2 * GROUP_CONTROL_LOG_MAX + 10; i += 1) record = foldGroupRows(record, [row(GROUP_KIND.PROFILE, guest, { name: `junk ${i}` }, 3_000 + i)]).record;
    expect(record.controlRows.length).toBeLessThanOrEqual(2 * GROUP_CONTROL_LOG_MAX);
    expect(record.controlRows.some((s: any) => s.ok !== false && s.kind === GROUP_KIND.PROFILE), 'the accepted row stays').toBe(true);
    expect(record.name).toBe('kept');
  });

  it('GRFB-22: an admission older than the dated removal of its key does not seat it, the log long past the removal', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const removedLongAgo = { ...start([owner, coadmin]), goneAt: { [hex(guest)]: 3_000 }, controlLog: [] };
    expect(seated(fold(removedLongAgo, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 2_000)]), guest), 'MEASURED before: seated again on every device').toBe(false);
    expect(seated(fold(removedLongAgo, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 4_000)]), guest), 'let in again after it: seated').toBe(true);
  });

  it('GRFB-23: a snapshot older than what the base holds adds its members, it does not replace them', async () => {
    const { owner, coadmin, guest, other, row, start, fold } = await room();
    const based = { ...start([owner, coadmin], { members: [member(other)] }), baseTop: [5_000, 0, 'ff'.repeat(32), 0, 99] };
    const older = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(guest)], admins: [owner, coadmin], owner }, 2_000);
    const after = fold(based, [older]);
    expect(seated(after, other), 'MEASURED before: dropped on every device by the older snapshot').toBe(true);
    expect(seated(after, guest)).toBe(true);
  });

  it('GRFB-24: a removal names the generation one above the head — the only number a rekey may name, so two admins that race name the same one', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const unopened = fold(start([owner, coadmin], { members: [member(guest)] }), [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 1, envelope: envelopeFor(1) }, 2_000)]);
    expect(currentGroupEpoch(unopened).generation, 'the envelope not opened here').toBe(0);
    expect(groupNextGeneration(unopened), 'a change not taken here is no step: the next names the same number, and the chain\'s order decides').toBe(1);
    expect(groupNextGeneration(start([owner]))).toBe(1);
    const at = (generation: number) => ({ kind: GROUP_KIND.REMOVE, generation, epoch: 20_400, seq: 1, senderGroupKey: owner, payload: { groupKey: guest, generation: generation + 1, envelope: envelopeFor(generation + 1) } });
    expect(groupRekeyOf(at(0))?.generation).toBe(1);
    expect(groupRekeyOf({ ...at(0), payload: { ...at(0).payload, generation: 2, envelope: envelopeFor(2) } }), 'two above: no rekey').toBeNull();
    expect(groupRekeyOf({ ...at(0), payload: { ...at(0).payload, envelope: envelopeFor(5) } }), 'the header names another').toBeNull();
  });

  it('GRFB-25: while the head is this device\'s own claim, the newest day of the generation before it is kept — a lost removal leaves a day key', async () => {
    const { owner, start } = await room();
    let record: any = start([owner], { self: owner });
    record = { ...record, epochs: record.epochs.map((e: any) => ({ ...e, read: true })) };
    record = adoptGroupGeneration(record, { epoch: 20_400, generation: 1, key: new Uint8Array(32).fill(7), speculative: true });
    const later = await advanceGroupWindow(record, (20_400 + 9) * 86_400);
    expect(later.epochs.some((e: any) => e.generation === 0), 'MEASURED before: every day of generation 0 pruned').toBe(true);
    const lost = later.epochs.filter((e: any) => e.generation === 0);
    expect(lost.length).toBeGreaterThan(0);
    const quiet = await advanceGroupWindow(later, (20_400 + 9) * 86_400);
    expect(quiet, 'MEASURED before: a new record every pass, serialized to find it unchanged').toBe(later);
    const read = markGroupEpochsRead(later, later.epochs);
    expect(markGroupEpochsRead(read, read.epochs)).toBe(read);
  });

  it('GRFB-26: the snapshot an invite pointed at, met by an ordinary read, is the base all the same', async () => {
    const { owner, coadmin, self, guest, row, fold } = await room();
    const snapshot = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner }, 3_000);
    const invitee = {
      ...createGroupRecord({ founding: { groupId, key: new Uint8Array(32).fill(1), epoch: 20_400, generation: 0 }, self, members: [], admins: [owner], owner: null, openedAt: 1_700 }),
      snapshot: { epoch: 20_400, generation: 0, admin: owner, seq: snapshot.seq, parts: 1, at: 0 }, snapshotApplied: false,
    };
    const later = row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 4_000);
    const earlier = row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 2_000);
    const after = fold(invitee, [snapshot, later], [earlier]);
    expect(after.snapshotApplied).toBe(true);
    expect(seated(after, guest), 'MEASURED before: refused for good — the base stayed the invite\'s, no owner').toBe(true);
  });

  it('GRFB-27: a former owner\'s snapshots name no admins with a lane to read, and every admin since the base is at most a room\'s size', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const keys = await Promise.all(Array.from({ length: 30 }, (_, i) => keyOf(0x40 + i)));
    const handed = fold(start([owner, coadmin], { members: [member(guest)] }), [row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin], owner: coadmin }, 1_000)]);
    const after = fold(handed, [row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(guest)], admins: keys, owner }, 2_000)]);
    expect(groupEverAdmins(after).map(hex).sort(), 'MEASURED before: every key the former owner named').toEqual([hex(owner), hex(coadmin)].sort());
  });

  it('GRFB-28: a fold again starts from seats with their pairs — a snapshot read late over a room of 200 is not checked seat by seat', async () => {
    const { owner, coadmin, row, start } = await room();
    const real = await Promise.all(Array.from({ length: 200 }, async (_, i) => {
      const kem = ml_kem768.keygen(new Uint8Array(64).fill(i + 1));
      const xs = new Uint8Array(32).fill((i * 7 + 3) & 255);
      return { groupKey: await keyOf(0x30 + i), wallet: `0:${String(i).padStart(64, '0')}`, keyId: null, name: null, x25519PublicKey: x25519.getPublicKey(xs), mlKem768PublicKey: kem.publicKey };
    }));
    let record: any = foldGroupRows(start([owner, coadmin], { members: real }), [row(GROUP_KIND.PROFILE, owner, { name: 'later' }, 3_000)]).record;
    const late = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), ...real], admins: [owner, coadmin], owner }, 2_000);
    const t0 = performance.now();
    const again = foldGroupRows(record, [late]);
    const ms = performance.now() - t0;
    expect(again.refolded).toBe(true);
    expect(again.record.members.find((m: any) => hex(m.groupKey) === hex(real[7].groupKey))?.mlKem768PublicKey).toEqual(real[7].mlKem768PublicKey);
    expect(ms, 'MEASURED before: an X25519 and an ML-KEM operation a seat — 1.15 s at 936').toBeLessThan(120);
  });

  it('GRFB-29: a rekey is a whole number above the generation its row is written in, named alike in the envelope\'s header — else none', async () => {
    const { owner, guest, row } = await room();
    const remove = (generation: number, envelope: Uint8Array) => row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation, envelope }, 2_000);
    expect(groupRekeyOf(remove(1, envelopeFor(1)))?.generation).toBe(1);
    expect(groupRekeyOf(remove(0, envelopeFor(0))), 'MEASURED before: the room\'s own generation taken over, its founding key dropped everywhere').toBeNull();
    expect(groupRekeyOf(remove(1, envelopeFor(7))), 'MEASURED before: the header and the payload naming two generations').toBeNull();
    expect(groupRekeyOf(remove(1.5, envelopeFor(1)))).toBeNull();
    expect(groupRekeyOf(remove(2 ** 31, envelopeFor(0)))).toBeNull();
    expect(groupRekeyOf({ ...remove(1, envelopeFor(1)), generation: 1 }), 'written in generation 1').toBeNull();
  });

  it('GRFB-30: an admission is judged by the dates of removals the fold took and the owner\'s snapshot gave — not a co-admin\'s snapshot\'s', async () => {
    const { owner, coadmin, guest, row, start, fold, foldBase } = await room();
    const forged = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin)], admins: [owner, coadmin], owner, removals: { [hex(guest)]: 4_000_000_000 } }, 2_000);
    const back = fold(start([owner, coadmin]), [forged], [row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 3_000)]);
    expect(seated(back, guest), 'MEASURED before: refused on every device, for good').toBe(true);
    const owners = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin)], admins: [owner, coadmin], owner, removals: { [hex(guest)]: 3_900 } }, 4_000);
    const dated = foldBase(start([owner, coadmin]), [owners]);
    expect(dated.goneAt[hex(guest)], 'the owner\'s date stands, no later than its snapshot').toBe(3_900);
    expect(seated(fold(dated, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 4_500)]), guest), 'let in after it: in').toBe(true);
  });

  it('GRFB-31: an invite is spent by a row written after it — a fold again over the first membership\'s rows leaves a new invite pending', async () => {
    const { owner, guest, row, start, fold } = await room();
    const firstTime = row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_000);
    const removed = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null }, 1_500);
    let record: any = fold(start([owner], { self: owner }), [firstTime, removed]);
    record = notePendingGroupInvite(record, { wallet: `0:${hex(guest)}`, keyId: null, name: null, at: 2_000 });
    const again = foldGroupRows(record, [row(GROUP_KIND.PROFILE, owner, { name: 'older' }, 1_200)]);
    expect(again.refolded).toBe(true);
    expect((again.record.pendingInvites ?? []).length, 'MEASURED before: spent by the first admission, folded again').toBe(1);
    const admitted = fold(again.record, [row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 2_500)]);
    expect((admitted.pendingInvites ?? []).length, 'spent by the admission that answers it').toBe(0);
  });

  it('GRFB-32: a leave written by the owner\'s device changes no key, and does not move the next removal\'s generation', async () => {
    const { owner, guest, row, start, fold } = await room();
    const acked = fold(start([owner], { self: owner }), [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 1, envelope: null }, 2_000)]);
    expect(groupNextGeneration(acked), 'MEASURED before: 2 — generation 1 skipped, its lanes read by nobody after the next rekey').toBe(1);
  });

  it('GRFB-33: a rekey must reach everyone in the room where its row stands — and nobody is let off it for being new or for having named the owner', async () => {
    const { owner, coadmin, self, guest, other, row, start, fold } = await room();
    let record: any = start([owner, coadmin], { members: [member(guest)] });
    record = fold(record, [row(GROUP_KIND.ADMIT, owner, { members: [member(other)] }, 1_990)]);
    const removal = foldGroupRows(record, [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 1, envelope: envelopeFor(1) }, 2_000)]);
    const need = removal.rekeys[0].need;
    expect(need, 'MEASURED round 179: the owner and the admins alone — one row cut every member off').toEqual([hex(owner), hex(coadmin), hex(self), hex(other)].sort());
    expect(need, 'the victim is not on it').not.toContain(hex(guest));
    expect(removal.record.controlRows.find((s: any) => s.kind === GROUP_KIND.REMOVE).need, 'kept with its envelope').toEqual(need);
    const named = fold(start([owner, coadmin], { members: [member(guest)] }), [row(GROUP_KIND.ADMIT, coadmin, { members: [member(owner), member(self)] }, 1_995)]);
    expect(foldGroupRows(named, [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 1, envelope: envelopeFor(1) }, 2_000)]).rekeys[0].need, 'MEASURED round 177: one admission took the owner off it').toContain(hex(owner));
    const keyless = fold(start([owner, coadmin]), [row(GROUP_KIND.ADMIT, coadmin, { members: [{ ...member(other), x25519PublicKey: null, mlKem768PublicKey: null }] }, 2_100)]);
    expect(seated(keyless, other)).toBe(true);
    expect(groupRekeyNeed(keyless, { victim: guest })).not.toContain(hex(other));
  });

  it('GRFB-35: a leave from a daily lane waits seated until an admin writes it down — every device holds the same room, and the same list a key change must reach', async () => {
    const { owner, coadmin, self, guest, other, row, start, fold } = await room();
    for (const leaver of [guest, coadmin]) {
      const leave = row(GROUP_KIND.LEAVE, leaver, { groupKey: leaver }, 1_500, { roster: undefined });
      const read = fold(start([owner, coadmin], { members: [member(guest)] }), [leave]);
      const unread = start([owner, coadmin], { members: [member(guest)] });
      expect(seated(read, leaver), 'MEASURED round 177: taken out where it was read, not where it was not').toBe(true);
      expect(Object.keys(read.leaving)).toEqual([hex(leaver)]);
      expect(groupRekeyNeed(read, { victim: self })).toEqual(groupRekeyNeed(unread, { victim: self }));
      const written = row(GROUP_KIND.REMOVE, owner, { groupKey: leaver, generation: 0, envelope: null, leave: true, also: [[other, 1_400]] }, 1_600);
      for (const before of [read, unread]) {
        const after = fold({ ...before, members: [...before.members, member(other)] }, [written]);
        expect(seated(after, leaver)).toBe(false);
        expect(seated(after, other), 'the leave it writes beside its own').toBe(false);
        expect(after.leaving ?? {}).toEqual({});
      }
    }
    const coWritten = fold(start([owner, coadmin], { members: [member(guest)] }), [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: null, leave: true, also: [[owner, 1_400]] }, 1_600)]);
    expect(seated(coWritten, guest), 'a co-admin writes down a member\'s leave').toBe(false);
    expect(seated(coWritten, owner)).toBe(true);
    const back = fold(start([owner, coadmin], { members: [member(guest)] }), [row(GROUP_KIND.ADMIT, owner, { members: [member(other)] }, 1_500)]);
    expect(seated(fold(back, [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true, also: [[other, 1_400]] }, 1_600)]), other)).toBe(false);
    const nobody = fold(start([owner, coadmin], { members: [member(guest)] }), [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true, also: [[other, 1_400]] }, 1_600)]);
    expect(seated(nobody, other)).toBe(false);
    expect(nobody.goneAt?.[hex(other)], 'MEASURED round 181: 63 unseated keys a row, each dated, sorted the map').toBeUndefined();
    const admitted = fold(start([owner, coadmin], { self: owner }), [row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_400)]);
    const old = { ...admitted, members: admitted.members.filter((m: any) => hex(m.groupKey) !== hex(guest)), leaving: {},
      controlLog: [...(admitted.controlLog ?? []), { kind: GROUP_KIND.LEAVE, keys: [hex(guest)], stamp: [1_500, 0, hex(guest), 0] }] };
    expect(seated(old, guest), 'taken out, as that build did').toBe(false);
    const stored = JSON.parse(JSON.stringify(serializeGroupRecord(old)));
    delete stored.leaving;
    const migrated = parseGroupRecord(stored);
    expect(seated(migrated, guest)).toBe(true);
    expect(Object.keys(migrated.leaving)).toEqual([hex(guest)]);
    expect(migrated.leavesToAck, 'the owner\'s device writes it down').toEqual([hex(guest)]);
  });

  it('GRFB-36: a key seated again comes only with the pair it had — read in order or folded again; a co-admin\'s roster unseats nobody', async () => {
    const { owner, coadmin, self, guest, other, row, start, fold } = await room();
    const omitting = fold(start([owner, coadmin], { members: [member(guest, 0x41)] }),
      [row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 2_000)]);
    expect(seated(omitting, guest), 'MEASURED before: dropped without a word').toBe(true);
    const removed = fold(start([owner, coadmin], { members: [member(guest, 0x41)] }), [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: null }, 2_000)]);
    const reseat = row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x43)] }, 2_100);
    expect(seated(fold(removed, [reseat]), guest), 'MEASURED before: seated under the co-admin\'s pair, and every later key wrapped to it').toBe(false);
    expect(seated(fold(removed, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x41)] }, 2_100)]), guest)).toBe(true);
    const inOrder = fold(removed, [reseat]);
    const again = foldGroupRows(inOrder, [row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 1_000)]);
    expect(again.refolded).toBe(true);
    expect(seated(again.record, guest), 'MEASURED before: the kept row reloaded with the real pair, and seated').toBe(false);
    const phantom = fold(start([owner, coadmin]), [row(GROUP_KIND.ADMIT, coadmin, { members: [member(other, 0x43)] }, 2_000)]);
    const out = fold(phantom, [row(GROUP_KIND.REMOVE, owner, { groupKey: other, generation: 0, envelope: null }, 2_100)]);
    expect(seated(fold(out, [row(GROUP_KIND.ADMIT, owner, { members: [member(other, 0x41)] }, 2_200)]), other), 'MEASURED round 179: the pin kept the co-admin\'s pair for good').toBe(true);
    expect(seated(fold(out, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(other, 0x41)] }, 2_200)]), other)).toBe(false);
    const replayedBy = (sender: Uint8Array) => fold(fold(removed, [reseat]),
      [row(GROUP_KIND.ROSTER, sender, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 2_200)]);
    expect(seated(replayedBy(coadmin), guest), 'a co-admin\'s roster').toBe(false);
    expect(seated(replayedBy(owner), guest), 'the owner\'s roster').toBe(false);
    const back = parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord(removed))));
    expect(back.formerPairs).toEqual(removed.formerPairs);
    expect(Object.values(back.formerPairs)[0]).toMatchObject({ at: 2_000 });
  });

  it('GRFB-37: a removal a roster dates is dated no later than the roster — a co-admin\'s date in 2096 does not bar anybody', async () => {
    const { owner, coadmin, guest, row, start, foldBase, fold } = await room();
    const forged = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin)], admins: [owner, coadmin], owner, removals: { [hex(guest)]: 4_000_000_000 } }, 2_000);
    const record = foldBase(start([owner, coadmin]), [forged]);
    expect(record.removals[hex(guest)], 'MEASURED before: 4,000,000,000 — copied by the owner\'s next snapshot, the member barred for good').toBe(2_000);
    expect(seated(fold(record, [row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 3_000)]), guest)).toBe(true);
  });

  it('GRFB-38: a restore\'s pointer is the owner\'s roster only — the backup names the owner and the admins instead', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const coRoster = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 2_000);
    const held = fold(start([owner, coadmin]), [coRoster]);
    expect(held.snapshot ?? null, 'MEASURED round 182: a co-admin\'s roster read by a newcomer was taken as the owner\'s word').toBeNull();
    const ownRoster = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 2_100);
    expect(fold(start([owner, coadmin]), [ownRoster]).snapshot).toMatchObject({ admin: owner });
    const entry: any = groupRecoveryEntry(start([owner, coadmin, guest]));
    expect(entry.o).toBe(hex(owner));
    expect(entry.m).toEqual([hex(owner), hex(coadmin), hex(guest)]);
    const secret: any = groupsRecoverySecret(entry);
    expect(secret.owner).toBe(hex(owner));
    expect(secret.admins).toEqual([hex(owner), hex(coadmin), hex(guest)]);
    const older: any = { ...entry };
    delete older.o;
    delete older.m;
    expect(groupsRecoverySecret(older)).toMatchObject({ owner: null, admins: [] });
    expect(groupsRecoverySecret({ ...entry, o: 'zz', m: ['nope', 7] }) as any).toMatchObject({ owner: null, admins: [] });
  });

  it('GRFB-39: the room\'s size caps new seats only — a roster over a room seated past it keeps everybody seated', async () => {
    const { owner, coadmin, self, row, start, fold } = await room();
    const keyAt = async (i: number) => { const seed = new Uint8Array(32).fill(0x0c); seed[0] = i >> 8; seed[1] = i & 255; return groupMemberPublicKey(await groupMemberSeed({ vaultSeed: seed, groupId })); };
    const extra = await Promise.all(Array.from({ length: GROUP_MEMBERS_MAX - 1 }, (_, i) => keyAt(i)));
    const crowded = start([owner, coadmin], { members: extra.map((k) => member(k)) });
    expect(crowded.members.length).toBe(GROUP_MEMBERS_MAX + 2);
    const newcomer = await keyAt(5_000);
    const roster = row(GROUP_KIND.ROSTER, owner, { members: [...crowded.members, member(newcomer)], admins: [owner, coadmin], owner, asOf: {} }, 2_000);
    const after = fold(crowded, [roster]);
    expect(after.members.length, 'MEASURED round 182: cut to 1,024, two seated members dropped by a roster').toBe(GROUP_MEMBERS_MAX + 2);
    expect(seated(after, self)).toBe(true);
    expect(seated(after, newcomer), 'no new seat in a full room').toBe(false);
  }, 60_000);

  it('GRFB-68: the replay seats no more than the room seats', async () => {
    const { owner, coadmin, self, row, start, fold } = await room();
    const keyAt = async (i: number) => { const seed = new Uint8Array(32).fill(0x0d); seed[0] = i >> 8; seed[1] = i & 255; return groupMemberPublicKey(await groupMemberSeed({ vaultSeed: seed, groupId })); };
    const extra = await Promise.all(Array.from({ length: GROUP_MEMBERS_MAX - 10 }, (_, i) => keyAt(i)));
    const nearlyFull = start([owner, coadmin], { members: extra.map((k) => member(k)) });
    const fresh = await Promise.all(Array.from({ length: 40 }, (_, i) => keyAt(3_000 + i)));
    const admitted = fold(nearlyFull, [row(GROUP_KIND.ADMIT, coadmin, { members: fresh.map((k) => member(k)) }, 2_000)]);
    expect(admitted.members.length, 'the admission seats the places').toBe(GROUP_MEMBERS_MAX);
    const replayed = fold(admitted, [row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 2_100)]);
    expect(replayed.members.length).toBeLessThanOrEqual(GROUP_MEMBERS_MAX);
  }, 120_000);

  it('GRFB-40: a leave written down is no removal — the door\'s date is not set by it, and the leaver is not told it was removed', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const leave = row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 1_500, { roster: undefined });
    const written = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true }, 1_600);
    const after = fold(start([owner, coadmin], { members: [member(guest)] }), [leave], [written]);
    expect(seated(after, guest)).toBe(false);
    expect(after.removals?.[hex(guest)], 'MEASURED round 182: a leave written down dated as a removal — the priced door charged again').toBeUndefined();
    for (const reads of [[[written], [leave]], [[written, leave]], [[leave, written]]]) {
      const read = fold(start([owner, coadmin], { members: [member(guest)] }), ...reads);
      expect(seated(read, guest)).toBe(false);
      expect(read.removals?.[hex(guest)]).toBeUndefined();
    }
    const later = fold(after, [row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {}, removals: {} }, 1_700)]);
    expect(later.removals?.[hex(guest)]).toBeUndefined();
    const oldRemoval = fold(start([owner, coadmin], { members: [member(guest)] }), [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null }, 1_600)]);
    expect(oldRemoval.removals?.[hex(guest)], 'MEASURED round 184: read as a leave written down — the removed member came back free').toBe(1_600);
    const removed = fold(start([owner, coadmin], { members: [member(guest)] }), [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, 1_600)]);
    expect(removed.removals?.[hex(guest)]).toBe(1_600);
    const kept = { ...removed, controlRows: (removed.controlRows ?? []).map((s: any) => { const { env, ...rest } = s; return rest; }) };
    const again = foldGroupRows(kept, [row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 1_000)]);
    expect(again.refolded).toBe(true);
    expect(again.record.removals?.[hex(guest)], 'MEASURED round 184: a fold again took the kept removal for a write-down').toBe(1_600);
    const mine = fold(start([owner, coadmin], { self }), [row(GROUP_KIND.LEAVE, self, { groupKey: self }, 2_500, { roster: undefined })],
      [row(GROUP_KIND.REMOVE, owner, { groupKey: self, generation: 0, envelope: null, leave: true }, 2_600)]);
    expect(mine.leftAt).toBeTruthy();
    expect(mine.removedAt ?? null).toBeNull();
    const mineLate = fold(start([owner, coadmin], { self }), [row(GROUP_KIND.REMOVE, owner, { groupKey: self, generation: 0, envelope: null, leave: true }, 2_600)],
      [row(GROUP_KIND.LEAVE, self, { groupKey: self }, 2_500, { roster: undefined })]);
    expect(mineLate.removedAt ?? null, 'MEASURED round 183: the leaver\'s own app charged the whole price again').toBeNull();
    const beside = fold(start([owner, coadmin], { self, members: [member(guest)] }), [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true, also: [[self, 2_400]] }, 2_600)]);
    expect(beside.leftAt).toBeTruthy();
    expect(beside.removedAt ?? null).toBeNull();
  });

  it('GRFB-41: a field longer than its length byte is cut at a character\'s start — every roster is still written', () => {
    const wide = String.fromCharCode(0xe9).repeat(200);
    const key = new Uint8Array(32).fill(9);
    const bytes = encodeGroupRoster({ members: [{ groupKey: key, wallet: wide, keyId: wide, name: 'x'.repeat(70_000), x25519PublicKey: null, mlKem768PublicKey: null }], admins: [] });
    const roster: any = decodeGroupPayload(GROUP_KIND.ROSTER, bytes);
    const [m] = roster.members;
    expect(m.wallet).toBe(String.fromCharCode(0xe9).repeat(127));
    expect(m.keyId).toBe(String.fromCharCode(0xe9).repeat(127));
    expect(m.name.startsWith('xxx'), 'MEASURED round 182: a name of 70,000 bytes threw, and no roster of that room was written again').toBe(true);
    expect(m.wallet.includes(String.fromCharCode(0xfffd)), 'cut at a character, not in one').toBe(false);
  });

  it('GRFB-42: a key change reaches every seat it can be wrapped to — two seats under pairs no seal takes do not stop every removal', async () => {
    const { owner, coadmin, self, guest, other, row, start, fold } = await room();
    const bad = (k: Uint8Array) => ({ ...member(k), x25519PublicKey: new Uint8Array(32), mlKem768PublicKey: new Uint8Array(1184).fill(0xff) });
    const record = fold(start([owner, coadmin]), [row(GROUP_KIND.ADMIT, coadmin, { members: [bad(guest), bad(other)] }, 2_000)]);
    expect(seated(record, guest)).toBe(true);
    const need = groupRekeyNeed(record, { victim: self });
    expect(need, 'MEASURED round 183: listed, and no sealer could reach them — no removal was written again').not.toContain(hex(guest));
    expect(need).not.toContain(hex(other));
    expect(need).toContain(hex(owner));
    const base = start([owner, coadmin]);
    const bare = { ...base, members: [...base.members, { groupKey: guest, wallet: null, keyId: null, name: null, x25519PublicKey: null, mlKem768PublicKey: null, p: 'ab'.repeat(16) }] };
    expect(groupRekeyNeed(bare, { victim: self })).toContain(hex(guest));
  });

  it('GRFB-43: a roster whose writer never read the admitting lane does not seat again a member removed after the admission', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const admitted = fold(start([owner, coadmin]), [row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_800)]);
    const removed = fold(admitted, [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, 2_000)]);
    expect(seated(removed, guest)).toBe(false);
    const restoredRoster = (sender: Uint8Array, at: number) => row(GROUP_KIND.ROSTER, sender, {
      members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: { [hex(coadmin)]: { epoch: 20_400, seq: 99, g: 1 } },
    }, at);
    expect(seated(fold(removed, [restoredRoster(coadmin, 2_500)]), guest), 'MEASURED round 183: seated again on every other device').toBe(false);
    expect(seated(fold(removed, [restoredRoster(owner, 2_500)]), guest), 'and from a restored owner').toBe(false);
    const back = fold(removed, [row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 2_200)]);
    expect(seated(fold(back, [restoredRoster(owner, 2_600)]), guest)).toBe(true);
  });

  it('GRFB-44: the owner\'s roster\'s pins are taken, a co-admin\'s are not — and the owner\'s roster seats a key new here only with the pair it had; the owner\'s admission seats past it', async () => {
    const { owner, coadmin, self, guest, row, start, fold, foldBase } = await room();
    const pinned = fold(start([owner, coadmin], { members: [member(guest, 0x41)] }), [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, 2_000)]);
    const pins = Object.fromEntries(Object.entries(pinned.formerPairs).map(([id, held]: any) => [id, held.pin]));
    expect(Object.keys(pins)).toContain(hex(guest));
    const listed = { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} };
    const coTaught = fold(start([owner, coadmin]), [row(GROUP_KIND.ROSTER, coadmin, { ...listed, pins }, 2_100)]);
    expect(coTaught.formerPairs?.[hex(guest)]).toBeUndefined();
    expect((coTaught as any).heardPins).toBeUndefined();
    const taught = foldBase(start([owner, coadmin]), [row(GROUP_KIND.ROSTER, owner, { ...listed, pins }, 2_100)]);
    expect(taught.formerPairs?.[hex(guest)]?.pin).toBe(pins[hex(guest)]);
    expect(seated(fold(taught, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x43)] }, 2_200)]), guest)).toBe(false);
    expect(seated(fold(taught, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x41)] }, 2_200)]), guest), 'under the pair it had').toBe(true);
    const ownersRoster = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(guest, 0x43)], admins: [owner, coadmin], owner, asOf: { [hex(coadmin)]: { epoch: 20_400, seq: 99, g: 0 } } }, 2_300);
    expect(seated(fold(pinned, [ownersRoster]), guest), 'MEASURED round 183: a restored owner\'s snapshot spread a phantom seat to every device').toBe(false);
    expect(seated(fold(pinned, [row(GROUP_KIND.ADMIT, owner, { members: [member(guest, 0x43)] }, 2_300)]), guest)).toBe(true);
  });
  it('GRFB-45: the backup names the owner, the admins, the owner\'s wallet and pin only where no owner\'s roster starts the generation — a backup without them is written again once', async () => {
    const { owner, coadmin, start } = await room();
    const base = { ...start([owner, coadmin]), ownerSeal: { o: hex(owner), w: `0:${hex(owner)}`, s: 'ab'.repeat(64) } };
    const ownersPointer = { epoch: 20_400, generation: 0, admin: owner, seq: 3, parts: 1, at: 0 };
    const plain: any = groupRecoveryEntry({ ...base, snapshot: ownersPointer });
    expect(plain.s).toMatchObject({ a: hex(owner) });
    expect([plain.o, plain.w, plain.op], 'MEASURED round 183: every entry carried them — the backup held 8 to 48 rooms, not 64').toEqual([undefined, undefined, undefined]);
    expect(plain.m, 'the admins beside a pointer').toEqual([hex(owner), hex(coadmin)]);
    const coPointer: any = groupRecoveryEntry({ ...base, snapshot: { ...ownersPointer, admin: coadmin } });
    const none: any = groupRecoveryEntry(base);
    expect([coPointer.o, coPointer.w, coPointer.op]).toEqual([undefined, undefined, undefined]);
    expect(coPointer.m).toEqual([hex(owner), hex(coadmin)]);
    for (const entry of [none]) {
      expect(entry.o).toBe(hex(owner));
      expect(entry.m).toEqual([hex(owner), hex(coadmin)]);
      expect(entry.w).toBe(`0:${hex(owner)}`);
      expect(entry.op).toMatch(/^[0-9a-f]{32}$/);
    }
    const secret: any = groupsRecoverySecret(none);
    expect(secret.ownerWallet).toBe(`0:${hex(owner)}`);
    expect(secret.ownerPin).toBe(none.op);
    expect((groupsRecoverySecret({ ...none, w: 'x'.repeat(200), op: 'nope' }) as any)).toMatchObject({ ownerWallet: null, ownerPin: null });
    const older: any = { ...none };
    delete older.o; delete older.m; delete older.w; delete older.op;
    expect(groupsRecoveryIsStale([none], [older], 20_400), 'MEASURED round 183: a backup from before them was never written again').toBe(true);
    expect(groupsRecoveryIsStale([none], [none], 20_400)).toBe(false);
    expect(groupsRecoveryIsStale([plain], [plain], 20_400)).toBe(false);
    expect(groupsRecoveryIsStale([none], [plain], 20_400), 'MEASURED round 184: every admin\'s own snapshot, in flight, wrote the blob twice').toBe(false);
    const priced: any = groupRecoveryEntry({ ...base, entryFee: '1000000000' });
    expect(priced.f).toBe('1000000000');
    expect(groupsRecoverySecret(priced)).toMatchObject({ entryFee: '1000000000' });
    expect(groupsRecoveryIsStale([priced], [none], 20_400)).toBe(true);
    expect(groupsRecoveryIsStale([none], [priced], 20_400)).toBe(false);
    expect(groupsRecoveryIsStale([{ ...priced, f: '2000000000' }], [priced], 20_400)).toBe(false);
    expect((groupRecoveryEntry({ ...base, admins: [coadmin, owner] }) as any).m).toEqual((groupRecoveryEntry({ ...base, admins: [owner, coadmin] }) as any).m);
  });

  it('GRFB-46: the owner\'s seat a restore takes from its own backup keeps the owner\'s wallet, and takes only the owner\'s pair', async () => {
    const { owner, coadmin, self, row, start, fold } = await room();
    const pinOf = (fill: number) => createHash('sha256').update(Buffer.concat([Buffer.alloc(32, fill), Buffer.alloc(1184, fill)])).digest('hex').slice(0, 32);
    const base = start([owner, coadmin]);
    const restored = { ...base, members: [{ groupKey: owner, wallet: 'real-wallet', keyId: null, name: null, x25519PublicKey: null, mlKem768PublicKey: null, p: pinOf(0x41) }, member(coadmin), member(self)] };
    const forged = row(GROUP_KIND.ROSTER, coadmin, { members: [{ ...member(owner, 0x43), wallet: '0:forged' }, member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 2_000);
    const after = fold(restored, [forged]);
    const seat = after.members.find((m: any) => hex(m.groupKey) === hex(owner));
    expect(seat.wallet, 'MEASURED round 183: the door\'s price paid to the co-admin').toBe('real-wallet');
    expect(seat.x25519PublicKey ?? null, 'and every later key wrapped to it').toBeNull();
    const honest = fold(after, [row(GROUP_KIND.ROSTER, owner, { members: [member(owner, 0x41), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 2_100)]);
    expect(honest.members.find((m: any) => hex(m.groupKey) === hex(owner)).x25519PublicKey).toEqual(new Uint8Array(32).fill(0x41));
  });

  it('GRFB-47: a co-admin\'s made-up pins change nothing — not this device\'s own, not what an honest roster carries, not an admission; the owner\'s pin is the one taken', async () => {
    const { owner, coadmin, self, guest, other, row, start, fold, foldBase } = await room();
    const pinOf = (fill: number) => createHash('sha256').update(Buffer.concat([Buffer.alloc(32, fill), Buffer.alloc(1184, fill)])).digest('hex').slice(0, 32);
    const listed = { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} };
    const removed = fold(start([owner, coadmin], { members: [member(guest, 0x41), member(other)] }), [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, 2_000)]);
    const realPin = removed.formerPairs[hex(guest)].pin;
    const junk = (salt: number) => Object.fromEntries(Array.from({ length: 512 }, (_, i) => [createHash('sha256').update(`junk-${salt}-${i}`).digest('hex'), 'ab'.repeat(16)]));
    let held: any = removed;
    for (let r = 0; r < 8; r += 1) held = fold(held, [row(GROUP_KIND.ROSTER, coadmin, { ...listed, pins: junk(r) }, 2_100 + r)]);
    held = fold(held, [row(GROUP_KIND.REMOVE, owner, { groupKey: other, generation: 0, envelope: envelopeFor(1) }, 2_200)]);
    expect(held.formerPairs[hex(guest)]?.pin, 'MEASURED round 184: eight rosters of made-up pins and one departure erased it on every device').toBe(realPin);
    expect(Object.keys(held.formerPairs).length).toBe(2);
    expect(Object.keys(groupPinsForRoster(held)), 'MEASURED round 184: every honest roster carried the junk').not.toContain(Object.keys(junk(7))[0]);
    expect(seated(fold(held, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x43)] }, 2_300)]), guest)).toBe(false);
    const newcomer = await keyOf(0x7e);
    const prepinned = fold(start([owner, coadmin]), [row(GROUP_KIND.ROSTER, coadmin, { ...listed, pins: { [hex(newcomer)]: 'cd'.repeat(16) } }, 2_000)]);
    expect(seated(fold(prepinned, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(newcomer)] }, 2_100)]), newcomer), 'MEASURED round 184: one pin refused a co-admin\'s admission in silence').toBe(true);
    const forged = row(GROUP_KIND.ROSTER, coadmin, { ...listed, pins: { [hex(guest)]: pinOf(0x43) }, removals: { [hex(guest)]: 2_000 } }, 2_100);
    const ownersRoster = row(GROUP_KIND.ROSTER, owner, { ...listed, pins: { [hex(guest)]: pinOf(0x41) } }, 2_200);
    const windowed = foldBase(fold(start([owner, coadmin]), [forged]), [ownersRoster]);
    expect(seated(fold(windowed, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x43)] }, 2_300)]), guest), 'MEASURED round 184: the forged pin won, and the phantom was seated').toBe(false);
    let many: any = start([owner, coadmin]);
    for (let r = 0; r < 9; r += 1) many = foldBase(many, [row(GROUP_KIND.ROSTER, owner, { ...listed, pins: junk(100 + r) }, 3_000 + r)]);
    expect(Object.keys(many.formerPairs).length).toBe(4_096);
  });
  it('GRFB-49: a co-admin\'s pins refuse no admission another co-admin made — in a fold again, or after it', async () => {
    const { owner, coadmin, self, guest, other, row, start, fold } = await room();
    const listed = { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, other], owner, asOf: {} };
    const admitted = fold(start([owner, coadmin, other], { members: [member(other)] }), [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x41)] }, 2_000)]);
    const junk = fold(admitted, [row(GROUP_KIND.ROSTER, other, { ...listed, pins: { [hex(guest)]: 'ab'.repeat(16) } }, 2_100)]);
    const again = foldGroupRows(junk, [row(GROUP_KIND.PROFILE, owner, { name: 'renamed' }, 1_000)]);
    expect(again.refolded).toBe(true);
    expect(seated(again.record, guest), 'MEASURED round 186: the fold again refused the admission by a made-up pin, and the owner\'s next roster took the member out on every device').toBe(true);
  });
  it('GRFB-50: made-up removal dates erase no floor this device holds — a co-admin\'s roster\'s are heard apart, and a removal of a key nobody seats here dates nothing', async () => {
    const { owner, coadmin, self, guest, row, start, fold, foldBase } = await room();
    const listed = { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} };
    const removed = fold(start([owner, coadmin], { members: [member(guest)] }), [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, 2_000)]);
    expect(groupRemovedAt(removed, guest)).toBe(2_000);
    const dates = Object.fromEntries(Array.from({ length: 512 }, (_, i) => [createHash('sha256').update(`floor-${i}`).digest('hex'), 2_500]));
    const flooded = fold(removed, [row(GROUP_KIND.ROSTER, coadmin, { ...listed, removals: dates }, 3_000)]);
    expect(groupRemovedAt(flooded, guest), 'MEASURED round 185: the door\'s floor gone on every device, the owner\'s too').toBe(2_000);
    expect(Object.keys(flooded.removals)).toEqual([hex(guest)]);
    const heardOnly = foldBase(start([owner, coadmin]), [row(GROUP_KIND.ROSTER, coadmin, { ...listed, removals: { [hex(guest)]: 2_000 } }, 2_100)]);
    expect(groupRemovedAt(heardOnly, guest)).toBe(2_000);
    expect(parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord(heardOnly)))).heardRemovals).toEqual(heardOnly.heardRemovals);
    const strangers = await Promise.all(Array.from({ length: 520 }, async (_, i) => { const seed = new Uint8Array(32).fill(0x0d); seed[0] = i >> 8; seed[1] = i & 255; return groupMemberPublicKey(await groupMemberSeed({ vaultSeed: seed, groupId })); }));
    const rows = strangers.map((k, i) => row(GROUP_KIND.REMOVE, coadmin, { groupKey: k, generation: 0, envelope: envelopeFor(1) }, 3_000 + i));
    const after = fold(removed, rows);
    expect(groupRemovedAt(after, guest)).toBe(2_000);
    expect(Object.keys(after.removals)).toEqual([hex(guest)]);
  }, 60_000);
  it('GRFB-51: with no roster of its generation from the owner, the backup names the latest one this device read back — while a restore can walk from it', async () => {
    const { owner, coadmin, self, row, start, fold } = await room();
    const listed = { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} };
    const rosterKey0 = new Uint8Array(32).fill(5);
    const read = fold({ ...start([owner, coadmin]), rosterKeys: { 0: rosterKey0 } }, [row(GROUP_KIND.ROSTER, owner, listed, 2_000)]);
    expect(read.ownerBase).toMatchObject({ generation: 0, epoch: 20_400, admin: hex(owner), rosterKey: hex(rosterKey0) });
    const moved = adoptGroupGeneration(read, { epoch: 20_401, generation: 1, key: new Uint8Array(32).fill(7), stamp: [2_100, 0, hex(coadmin), 1] });
    const entry: any = groupRecoveryEntry(moved);
    expect(entry.n, 'MEASURED rounds 181-189: the head generation, and a restore that trusted the co-admin\'s roster or the starter the backup named').toBe(0);
    expect(entry.s).toMatchObject({ e: 20_400, a: hex(owner) });
    expect(entry.r).toBe(hex(rosterKey0));
    expect([entry.o, entry.m, entry.st]).toEqual([undefined, undefined, undefined]);
    expect(parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord(moved)))).ownerBase).toEqual(moved.ownerBase);
    const coRead = fold({ ...start([owner, coadmin]), rosterKeys: { 0: rosterKey0 } }, [row(GROUP_KIND.ROSTER, coadmin, listed, 2_000)]);
    expect(coRead.ownerBase).toBeUndefined();
    const ownRead = fold({ ...start([owner, coadmin], { self: coadmin }), rosterKeys: { 0: rosterKey0 } }, [row(GROUP_KIND.ROSTER, coadmin, listed, 2_000)]);
    expect(ownRead.ownerBase).toMatchObject({ admin: hex(coadmin) });
    {
      const day = 20_401 * 86_400;
      const inOne = adoptGroupGeneration({ ...read, rosterKeys: { 0: rosterKey0, 1: new Uint8Array(32).fill(6) } }, { epoch: 20_401, generation: 1, key: new Uint8Array(32).fill(7), stamp: [day + 100, 0, hex(coadmin), 1] });
      const ownersOne = fold(inOne, [row(GROUP_KIND.ROSTER, owner, listed, day + 300, { generation: 1, epoch: 20_401 })]);
      expect(ownersOne.ownerBase).toMatchObject({ generation: 1 });
      expect(ownersOne.ownerBasePrev).toMatchObject({ generation: 0, admin: hex(owner) });
      expect(parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord(ownersOne)))).ownerBasePrev, 'kept across a reload').toEqual(ownersOne.ownerBasePrev);
      const closedUnder = adoptGroupGeneration(ownersOne, { epoch: 20_401, generation: 2, key: new Uint8Array(32).fill(9), stamp: [day + 200, 0, hex(coadmin), 1] });
      const after = foldGroupRowsAgainIfLate(closedUnder);
      expect(after.ownerBase, 'the base before it, back').toMatchObject({ generation: 0, admin: hex(owner) });
      const base1 = ownersOne.ownerBase;
      const coAtItsPlace = fold(ownersOne, [row(GROUP_KIND.ROSTER, coadmin, listed, day + 400, { generation: 1, epoch: 20_401, seq: base1.seq })]);
      const closedBetween = adoptGroupGeneration(coAtItsPlace, { epoch: 20_401, generation: 2, key: new Uint8Array(32).fill(9), stamp: [day + 350, 0, hex(coadmin), 1] });
      expect(foldGroupRowsAgainIfLate(closedBetween).ownerBase, 'kept').toMatchObject({ generation: 1, admin: hex(owner) });
    }
    const far = adoptGroupGeneration(read, { epoch: 20_400 + 301, generation: 1, key: new Uint8Array(32).fill(7), stamp: [2_100, 0, hex(coadmin), 1] });
    const farEntry: any = groupRecoveryEntry(far);
    expect(farEntry.n).toBe(1);
    expect(farEntry.o).toBe(hex(owner));
    const handed: any = groupRecoveryEntry({ ...moved, owner: coadmin });
    expect(handed.n).toBe(0);
    expect(handed.o).toBeUndefined();
    expect(handed.h, 'not while the base is young (MEASURED round 191: in every base entry the backup held 28 rooms instead of 64)').toBeUndefined();
    const aged = adoptGroupGeneration(read, { epoch: 20_600, generation: 1, key: new Uint8Array(32).fill(7), stamp: [2_100, 0, hex(coadmin), 1] });
    const agedEntry: any = groupRecoveryEntry({ ...aged, owner: coadmin });
    expect(agedEntry.n).toBe(0);
    expect(agedEntry.h).toMatchObject({ n: 1, e: 20_600, o: hex(coadmin) });
    expect((groupsRecoverySecret(agedEntry) as any).head).toMatchObject({ generation: 1, epoch: 20_600, owner: hex(coadmin), fromBackup: true });
    expect(groupsRecoveryIsStale([agedEntry], [handed], 20_600)).toBe(true);
    expect(groupsRecoveryIsStale([agedEntry], [agedEntry], 20_600)).toBe(false);
    const rosterKey1 = new Uint8Array(32).fill(6);
    const claimed = adoptGroupGeneration({ ...start([owner, coadmin], { self: owner }), rosterKeys: { 0: rosterKey0, 1: rosterKey1 } }, { epoch: 20_401, generation: 1, key: new Uint8Array(32).fill(8), speculative: true });
    const ownBack = fold(claimed, [row(GROUP_KIND.ROSTER, owner, listed, 2_200, { generation: 1, epoch: 20_401 })]);
    expect(ownBack.ownerBase?.generation, 'not under the unjudged claim').not.toBe(1);
    const settled = adoptGroupGeneration(ownBack, { epoch: 20_401, generation: 1, key: new Uint8Array(32).fill(8), stamp: [2_150, 0, hex(owner), 1] });
    expect(settled.ownerBase, 'named when the chain shows it').toMatchObject({ generation: 1, admin: hex(owner), rosterKey: hex(rosterKey1) });
    const next2 = adoptGroupGeneration(settled, { epoch: 20_402, generation: 2, key: new Uint8Array(32).fill(9), stamp: [2_300, 0, hex(coadmin), 1] });
    expect((groupRecoveryEntry(next2) as any).n).toBe(1);
    expect((groupRecoveryEntry({ ...next2, rosterKeys: { ...next2.rosterKeys, 1: new Uint8Array(32).fill(0x0e) } }) as any).n).toBe(2);
  });

  it('GRFB-53: the owner\'s roster read past the kept rows\' bound keeps its pins and its removal dates', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const pinOf = (fill: number) => createHash('sha256').update(Buffer.concat([Buffer.alloc(32, fill), Buffer.alloc(1184, fill)])).digest('hex').slice(0, 32);
    let record: any = start([owner, coadmin]);
    const names = Array.from({ length: 1_100 }, (_, i) => row(GROUP_KIND.PROFILE, owner, { name: `room ${i}` }, 3_000 + i));
    record = fold(record, names);
    expect(Array.isArray(record.baseTop), 'the kept rows past their bound').toBe(true);
    const late = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {}, pins: { [hex(guest)]: pinOf(0x41) }, removals: { [hex(guest)]: 2_000 } }, 2_500);
    const after = fold(record, [late]);
    expect(after.removals?.[hex(guest)], 'MEASURED round 188: the door floor 0').toBe(2_000);
    expect(after.formerPairs?.[hex(guest)]?.pin, 'MEASURED round 188: a co-admin admission under its own pair seated the removed member').toBe(pinOf(0x41));
    expect(seated(fold(after, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x43)] }, 4_200)]), guest)).toBe(false);
  }, 60_000);

  it('GRFB-54: a generation\'s lanes close at the key change that ended it — a row written there later is nobody\'s, read late or in the same pass, and is not kept', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const key1 = new Uint8Array(32).fill(7);
    const closed = adoptGroupGeneration(start([owner, coadmin], { members: [member(guest)] }), { epoch: 0, generation: 1, key: key1, stamp: [2_000, 0, hex(owner), 1] });
    expect(closed.closedAt).toEqual({ 0: 2_000 });
    const late = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, 2_000 + 3 * 86_400);
    expect(seated(fold(closed, [late]), guest), 'MEASURED round 191: folded by every restore from that generation and every device back from away').toBe(true);
    const anHourOn = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, 2_000 + 3_600);
    expect(seated(fold(closed, [anHourOn]), guest), 'MEASURED round 192: two days of grace by the stamp, read by lane day, and some devices took it').toBe(true);
    const marked = controlRowsOf(fold(closed, [late, anHourOn]));
    expect(marked.length).toBe(2);
    expect(marked.every((s: any) => s.late === true)).toBe(true);
    const takenBack = foldGroupRowsAgainIfLate(dropGroupGeneration(fold(closed, [late]), 1, key1));
    expect(seated(takenBack, guest), 'the generation taken back: the row is the room\'s again').toBe(false);
    const before = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, 1_999);
    expect(seated(fold(closed, [before]), guest), 'a row before the change').toBe(false);
    const back = { ...closed, epochs: closed.epochs.filter((e: any) => Number(e.generation) === 0) };
    expect(seated(fold(back, [late]), guest)).toBe(false);
    const readFirst = fold(start([owner, coadmin], { members: [member(guest)] }), [late]);
    expect(seated(readFirst, guest)).toBe(false);
    const thenClosed = adoptGroupGeneration(readFirst, { epoch: 0, generation: 1, key: key1, stamp: [2_000, 0, hex(owner), 1] });
    expect(seated(foldGroupRowsAgainIfLate(thenClosed), guest)).toBe(true);
    expect(parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord(closed)))).closedAt).toEqual({ 0: 2_000 });
  });

  it('GRFB-55: the backup writes the admins again when this device knows of a later change to them — never back to an older one', async () => {
    const { owner, coadmin, other, row, start, fold } = await room();
    const before = start([owner, coadmin, other], { members: [member(other)] });
    const demoted = fold(before, [row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin], owner: null }, 2_400)]);
    expect(demoted.adminsChangedAt).toBe(2_400);
    const older: any = groupRecoveryEntry(before);
    const newer: any = groupRecoveryEntry(demoted);
    expect(newer.ma).toBe(2_400);
    expect(groupsRecoveryIsStale([newer], [older], 20_400), 'MEASURED round 191: a demotion past the horizon left the demoted an admin of the restore').toBe(true);
    expect(groupsRecoveryIsStale([older], [newer], 20_400), 'a device that has not read it does not write it back').toBe(false);
    expect(groupsRecoveryIsStale([{ ...newer, ma: 9_999 }], [newer], 20_400)).toBe(false);
    const withH = (e: any) => ({ g: e.g, k: '11'.repeat(32), e: 20_400, n: 0, r: '05'.repeat(32), s: { e: 20_400, q: 1, p: 1, a: hex(owner) }, h: { k: e.k, e: e.e, n: 1, o: e.o, m: e.m, ...(e.ma ? { ma: e.ma } : {}) } });
    expect(groupsRecoveryIsStale([withH(newer)], [withH(older)], 20_400)).toBe(true);
    expect(groupsRecoveryIsStale([withH(older)], [withH(newer)], 20_400)).toBe(false);
  });

  it('GRFB-56: the rebase on a snapshot read late keeps the rows stamped after it', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const listed = { members: [member(owner), member(coadmin)], admins: [owner, coadmin], owner, asOf: {} };
    const laterFirst = fold(start([owner, coadmin]), [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 3_000)]);
    const snap = row(GROUP_KIND.ROSTER, owner, listed, 2_000);
    const based = groupBaseFromSnapshot(laterFirst, snap);
    expect((based.controlRows ?? []).length, 'MEASURED round 191: dropped — an admin appointed since and its key change never read again').toBe(1);
  });

  it('GRFB-57: a close holds only past a generation the chain showed, is forgotten with it, starts no earlier than its lane\'s day, and undoes this device\'s own late writes', async () => {
    const { owner, coadmin, self, guest, other, row, start, fold } = await room();
    const key1 = new Uint8Array(32).fill(7);
    const late = (at: number) => row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, at);
    const claimed = adoptGroupGeneration({ ...start([owner, coadmin], { members: [member(guest)] }), closedAt: { 0: 2_000 } }, { epoch: 0, generation: 1, key: key1, speculative: true });
    expect(seated(fold(claimed, [late(3_000)]), guest)).toBe(false);
    const closed = adoptGroupGeneration(start([owner, coadmin], { members: [member(guest)] }), { epoch: 0, generation: 1, key: key1, stamp: [2_000, 0, hex(owner), 1] });
    expect(dropGroupGeneration(closed, 1, key1).closedAt ?? {}).toEqual({});
    const tomorrow = adoptGroupGeneration(start([owner, coadmin]), { epoch: 20_401, generation: 1, key: key1, stamp: [20_400 * 86_400 + 3_600, 0, hex(coadmin), 1] });
    expect(tomorrow.closedAt).toEqual({ 0: 20_401 * 86_400 });
    const mine = fold(start([owner, coadmin], { self: owner }), [row(GROUP_KIND.ADMIT, owner, { members: [member(other)] }, 3_000)]);
    expect(seated(mine, other)).toBe(true);
    const thenClosed = adoptGroupGeneration(mine, { epoch: 0, generation: 1, key: key1, stamp: [2_000, 0, hex(coadmin), 1] });
    const undone = foldGroupRowsAgainIfLate(thenClosed);
    expect(seated(undone, other)).toBe(false);
    expect((undone.candidates ?? []).some((c: any) => hex(c.groupKey) === hex(other)), 'MEASURED round 193: dropped from the waiting list, nobody told').toBe(true);
    expect(undone.lastControlFailure).toMatchObject({ kind: GROUP_KIND.ADMIT, refused: true });
    const listed = { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} };
    const based = fold({ ...start([owner, coadmin], { self: owner }), rosterKeys: { 0: new Uint8Array(32).fill(5) } }, [row(GROUP_KIND.ROSTER, owner, listed, 3_000)]);
    expect(based.ownerBase).toBeTruthy();
    expect(foldGroupRowsAgainIfLate(adoptGroupGeneration(based, { epoch: 0, generation: 1, key: key1, stamp: [2_000, 0, hex(coadmin), 1] })).ownerBase).toBeUndefined();
  });

  it('GRFB-58: a co-admin\'s roster older than the snapshot a record is based on seats nobody new', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const ownersSnap = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 2_000);
    const based = groupBaseFromSnapshot(fold(start([owner, coadmin]), [ownersSnap]), ownersSnap);
    const older = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, asOf: {} }, 1_500);
    expect(seated(fold(based, [older]), guest), 'MEASURED round 193: a member removed between them came back').toBe(false);
    const newer = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, asOf: {} }, 2_500);
    expect(seated(fold(based, [newer]), guest), 'after its base a roster seats nobody — a seat is an admission\'s [R2.1, round 301]').toBe(false);
    expect(seated(fold(based, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 2_600)]), guest)).toBe(true);
  });

  it('GRFB-59: a row in tomorrow\'s lane, written today, is nobody\'s — on every device that reads it, whenever it does', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const day = 20_400;
    const early = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, day * 86_400 + 3_600, { epoch: day + 1 });
    expect(seated(fold(start([owner, coadmin], { members: [member(guest)] }), [early]), guest), 'MEASURED round 194: written early into tomorrow\'s lane, it undid the day for every device that came later (in production 1.5.28)').toBe(true);
    expect((fold(start([owner, coadmin], { members: [member(guest)] }), [early]).controlRows ?? []).length, 'not kept').toBe(0);
    const slack = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, (day + 1) * 86_400 - 300, { epoch: day + 1 });
    expect(seated(fold(start([owner, coadmin], { members: [member(guest)] }), [slack]), guest), 'a clock a little ahead of the chain').toBe(false);
  });

  it('GRFB-60: a roster dropped as late is no base on any device; an admission undone as late keeps its people\'s key pairs', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const key1 = new Uint8Array(32).fill(7);
    const listed = { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} };
    const read = fold({ ...start([owner, coadmin]), rosterKeys: { 0: new Uint8Array(32).fill(5) } }, [row(GROUP_KIND.ROSTER, owner, listed, 3_000)]);
    expect(read.ownerBase).toMatchObject({ admin: hex(owner) });
    const thenClosed = adoptGroupGeneration(read, { epoch: 0, generation: 1, key: key1, stamp: [2_000, 0, hex(coadmin), 1] });
    expect(foldGroupRowsAgainIfLate(thenClosed).ownerBase, 'MEASURED round 194: every device that read it with the key change kept it as its base').toBeUndefined();
    const mine = fold(start([owner, coadmin], { self: owner }), [row(GROUP_KIND.ADMIT, owner, { members: [member(other, 0x41)] }, 3_000)]);
    const undone = foldGroupRowsAgainIfLate(adoptGroupGeneration(mine, { epoch: 0, generation: 1, key: key1, stamp: [2_000, 0, hex(coadmin), 1] }));
    const waiting = (undone.candidates ?? []).find((c: any) => hex(c.groupKey) === hex(other));
    expect(waiting?.x25519PublicKey).toEqual(new Uint8Array(32).fill(0x41));
    expect(waiting?.mlKem768PublicKey).toEqual(new Uint8Array(1184).fill(0x41));
  });

  it('GRFB-61: a row in a lane ahead of its stamp is ordered no earlier than its lane\'s day; one written into yesterday\'s lane in its last ten minutes is nobody\'s; a late mark outlives a forgotten close', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const day = 20_400;
    const twoAhead = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, day * 86_400 + 86_399, { epoch: day + 2 });
    expect(controlOrder(twoAhead)[0]).toBe((day + 2) * 86_400);
    const inSlack = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, (day + 1) * 86_400 - 300, { epoch: day + 1 });
    expect(controlOrder(inSlack)[0]).toBe((day + 1) * 86_400);
    const onTime = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, day * 86_400 + 500, { epoch: day });
    expect(controlOrder(onTime)[0]).toBe(day * 86_400 + 500);
    const lastMinutes = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, (day + 2) * 86_400 - 120, { epoch: day });
    expect(seated(fold(start([owner, coadmin], { members: [member(guest)] }), [lastMinutes]), guest)).toBe(true);
    const yesterdayEarly = row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, (day + 1) * 86_400 + 60, { epoch: day });
    expect(seated(fold(start([owner, coadmin], { members: [member(guest)] }), [yesterdayEarly]), guest), 'yesterday\'s lane just after midnight').toBe(false);
    const key1 = new Uint8Array(32).fill(7);
    const closed = adoptGroupGeneration(start([owner, coadmin], { members: [member(guest)] }), { epoch: 0, generation: 1, key: key1, stamp: [2_000, 0, hex(owner), 1] });
    const marked = fold(closed, [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: envelopeFor(1) }, 3_000)]);
    const forgotten = foldGroupRowsAgainIfLate({ ...marked, closedAt: {} });
    expect(seated(forgotten, guest), 'MEASURED round 195: after 16 key changes the refused row was taken').toBe(true);
    const many = { ...marked, closedAt: Object.fromEntries(Array.from({ length: 17 }, (_, g) => [String(g), 1_000 + g])) };
    const next = adoptGroupGeneration(many, { epoch: 0, generation: 18, key: new Uint8Array(32).fill(9), stamp: [9_000, 0, hex(owner), 1] });
    expect(Object.keys(next.closedAt)).toContain('0');
  });

  it('GRFB-62: this device\'s own write a lane rule refuses is a refused write; the old generation is read from the day before its successor began; a key change at its lane\'s midnight waits', async () => {
    const { owner, coadmin, other, row, start } = await room();
    const day = 20_400;
    const late = row(GROUP_KIND.ADMIT, owner, { members: [member(other)] }, (day + 2) * 86_400 - 120, { epoch: day });
    const held = { ...start([owner, coadmin], { self: owner, members: [member(other)] }), pendingControl: [{ kind: GROUP_KIND.ADMIT, epoch: day, generation: 0, seq: late.seq, at: (day + 2) * 86_400 - 120, members: [memberForLog(member(other))], revert: {} }] };
    const settled = settlePendingControl(held, { rosterRows: [late], nowSec: (day + 2) * 86_400 });
    expect(settled.reverted.length, 'MEASURED round 196: confirmed on the device that wrote it, and it was cut off').toBe(1);
    expect(settled.record.lastControlFailure).toMatchObject({ refused: true });
    const { rosterReadsOfPreviousGeneration } = await import('../web/group-runtime.mjs');
    const record = adoptGroupGeneration({ ...start([owner, coadmin]), rosterKeys: { 0: new Uint8Array(32).fill(5) } }, { epoch: day + 1, generation: 1, key: new Uint8Array(32).fill(7), stamp: [(day + 1) * 86_400, 0, hex(owner), 1] });
    const reads = rosterReadsOfPreviousGeneration(record, { epoch: day + 1, generation: 1 });
    expect(reads[0]?.epochs?.[0]).toBe(day);
    const runtime = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(runtime).toContain("if (Number.isFinite(orderedAt) && orderedAt % GROUP_EPOCH_SECONDS === 0 && now() < orderedAt + GROUP_LANE_AHEAD_S) return { state: 'wait', midnight: true };");
    expect(runtime).toContain("if (error?.code === 'GROUP_ROOM_BEHIND') again.push([victimHex, now()]);");
    expect(runtime).toContain('if ([...waitingGenerations].some((g) => Number(rekey.generation) >= g)) continue;');
    expect(runtime).toContain("if (verdict.state === 'wait' && verdict.midnight === true) waitingGenerations.add(Number(rekey.generation));");
    expect(runtime).toContain('&& Number(r.stamp?.[0]) % GROUP_EPOCH_SECONDS === 0 && now() < Number(r.stamp?.[0]) + GROUP_LANE_AHEAD_S)) return { state: \'wait\', midnight: true };');
    expect(runtime).toContain("const waiting = new Error('a key change is waiting to be judged');");
    expect(runtime).toContain('const retryDue = retry.filter(([victimHex, at]) => stillOwed(String(victimHex).toLowerCase())');
    expect(runtime).toContain('&& !(Number(at) > 0 && seatedSince(String(victimHex).toLowerCase(), at)))');
    expect(runtime).toContain("&& (!x || !k || (String(m?.x ?? '').toLowerCase() === x && String(m?.k ?? '').toLowerCase() === k))));");
    const storeNow = readFileSync('web/group-store.mjs', 'utf8');
    expect(storeNow).toContain('if (!(next.epochs ?? []).some((e) => Number(e.generation) === generation)) next = dropOwnRowsOfClaim(next, generation);');
    expect(storeNow).toContain('stored = dropRefused(stored, (s) => ownOwed(s) || takesBack(s));');
    expect(storeNow).toContain('|| (selfHexSpill !== null && s.sender === selfHexSpill && unshown.has(Number(s.generation))) || ownOwed(s);');
    expect(storeNow).toContain('newest.set(s.sender, [...(newest.get(s.sender) ?? []), s.k]);');
    expect(runtime).toContain('if (pendingGroupRekeyStamps(record).some((r) => Number(r.generation) === Number(rekey.generation) && r.k !== rekey.k && stampBefore(r.stamp, rekey.stamp)');
    expect(runtime).toContain('if (shown && Array.isArray(rekey.stamp) && stampBefore(shown.stamp, rekey.stamp)) continue;');
    expect(storeNow).toContain('&& head && head.speculative !== true && Number(row.generation ?? -1) === Number(head.generation)\n            && (asBase || !(!Array.isArray(next.baseAt) && (next.snapshotApplied === false || next.awaitingBase === true))) ? namedOwnerBase(next, row) : {}),');
    expect(runtime).toContain('&& s.rekey === true && lost.some((l) => Number(l.generation) === Number(s.payload?.generation)))');
    expect(runtime).toContain("const stillOwed = (v) => Boolean(groupMember(record, unhexBytes(v))) || !removedByOther(v);");
    expect(runtime).toContain('const victims = owed.filter((v) => !remadeToday(v));');
    expect(runtime).toContain('if (!claimRoster && !ownLeave && claimWaits(given)) {');
    expect(runtime).toContain('return headNow?.speculative === true || pendingGroupRekeys(given).some((r) => Number(r.generation) >= Number(headNow?.generation ?? 0)');
    expect(runtime).toContain('&& Number(r.stamp?.[0]) % GROUP_EPOCH_SECONDS === 0 && now() < Number(r.stamp?.[0]) + GROUP_LANE_AHEAD_S);\n  };');
    expect(runtime).toContain('current = await writeConfirmedRoster(current, start);');
    expect(runtime).toContain('try { return await takeSnapshot(next, { claimRoster: true }); }');
    const store = readFileSync('web/group-store.mjs', 'utf8');
    expect(store).toContain('return rival.speculative === true ? dropOwnRowsOfClaim(next, generation) : next;');
    expect(store).toContain("&& e.speculative === true)) record = dropOwnRowsOfClaim(record, generation);");
    expect(store).toContain('|| (selfHexSpill !== null && s.sender === selfHexSpill && s.rekey === true && unshown.has(Number(s.payload?.generation)))');
    expect(store).toContain("const stillToJudge = (s) => (typeof s.env === 'string' && s.rekey === true && s.bad !== true && s.ok !== false)");
    expect(runtime).toContain('current = await republishLostRekeys(current, pendingBeforeSettle, { defer: tookKeyChange, hold: walked.rosterReadClean !== true });');
    expect(runtime).toContain('if ((record.lostRetry ?? []).some((e) => Number(e?.[2] ?? 0) > 0)) {');
    expect(runtime).toContain('if (!held || (held.leftAt && !ownLeaveUnlanded(held)) || !(generation > seen || (deferred && !held.leftAt))) break;');
    expect(runtime).toContain('const unmade = [...owed.filter((v) => remadeToday(v)), ...(defer ? victims.filter((v) => !deferredNow.includes(v)) : [])];');
    expect(runtime).toContain('for (const victimHex of (defer || hold) ? [] : victims) {');
    expect(runtime).toContain("&& Number(r.stamp?.[0]) % GROUP_EPOCH_SECONDS === 0)) {\n          const waiting = new Error('a key change is waiting to be judged');");
    expect(runtime).toContain('&& (e.keys ?? []).map((k) => String(k).toLowerCase()).includes(v) && (since === null || stampBefore(since, e.stamp)));');
    expect(runtime).toContain('const lostDue = lostRekeys.map((e) => e.victim?.groupKey).filter(Boolean).map((v) => String(v).toLowerCase()).filter((v) => stillOwed(v));');
    expect(runtime).toContain('for (const v of made) { delete remadeAt[v]; remadeAt[v] = now(); }');
    expect(runtime).toContain('const deferredNow = defer ? victims.filter((v) => Number(kept.get(v)?.deferred ?? 0) < GROUP_REMAKE_DEFERS) : (hold ? victims : []);');
    expect(runtime).toContain('export const GROUP_REMAKE_DEFERS = 3;');
    expect(runtime).toContain('if (head?.speculative === true && pendingGroupRekeys(record).some((r) => Number(r.generation) === Number(head.generation)');
  });

  it('GRFB-63: what is kept to be made again reads a plain list from the build before, and when each was last made', async () => {
    const { owner, coadmin, start } = await room();
    const key = 'ab'.repeat(32);
    const back = parseGroupRecord(JSON.parse(JSON.stringify({ ...serializeGroupRecord(start([owner, coadmin])), lostRetry: [key], remadeAt: { [key]: 5 } })));
    expect(back.lostRetry, 'MEASURED round 198: dropped, never made, nobody told').toEqual([[key, 0]]);
    const deferred = parseGroupRecord(JSON.parse(JSON.stringify({ ...serializeGroupRecord(start([owner, coadmin])), lostRetry: [[key, 7, 2]] })));
    expect(parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord(deferred)))).lostRetry).toEqual([[key, 7, 2]]);
    expect(back.remadeAt).toEqual({ [key]: 5 });
    const again = parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord(back))));
    expect(again.remadeAt, 'kept across a reload').toEqual({ [key]: 5 });
    expect(again.lostRetry).toEqual([[key, 0]]);
  });

  it('GRFB-65: a member written down as gone by somebody else and let in again is a member on its own device; one that left of its own is not', async () => {
    const { owner, coadmin, self, row, start, fold } = await room();
    const writtenDown = row(GROUP_KIND.REMOVE, coadmin, { groupKey: self, generation: 0, envelope: null, leave: true }, 2_000);
    const letBackIn = row(GROUP_KIND.ADMIT, owner, { members: [member(self)] }, 2_100);
    const gone = fold(start([owner, coadmin], { self }), [writtenDown]);
    expect(gone.leftAt, 'written down').toBeTruthy();
    const back = fold(gone, [letBackIn]);
    expect(seated(back, self)).toBe(true);
    expect(back.leftAt ?? null, 'a member again').toBeNull();
    const ownLeave = row(GROUP_KIND.LEAVE, self, { groupKey: self }, 1_900, { roster: undefined });
    const left = fold(start([owner, coadmin], { self }), [ownLeave], [writtenDown]);
    expect(fold(left, [letBackIn]).leftAt, 'its own leave').toBeTruthy();
    const pressed = parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord({ ...gone, leftHere: true }))));
    expect(pressed.leftHere, 'kept across a reload').toBe(true);
    expect(fold(pressed, [letBackIn]).leftAt, 'left at the press, its row not read yet').toBeTruthy();
    const removedThenIn = fold(pressed, [row(GROUP_KIND.REMOVE, coadmin, { groupKey: self, generation: 0, envelope: null }, 2_050)], [row(GROUP_KIND.ADMIT, coadmin, { members: [member(self)] }, 2_200)]);
    expect(removedThenIn.leftAt, 'still left').toBeTruthy();
  });

  it('GRFB-67: when a key was seated is kept apart from the control log, for a seat the fold made', async () => {
    const { owner, coadmin, guest, other, row, start, fold } = await room();
    const removed = fold(start([owner, coadmin], { members: [member(guest, 0x41)] }), [row(GROUP_KIND.REMOVE, coadmin, { groupKey: guest, generation: 0, envelope: null }, 2_000)]);
    const refused = fold(removed, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest, 0x43)] }, 2_100)]);
    expect(refused.seatedAt?.[hex(guest)]).toBeUndefined();
    const seatedAgain = fold(removed, [row(GROUP_KIND.ADMIT, owner, { members: [member(guest, 0x41)] }, 2_200)]);
    expect(seatedAgain.seatedAt?.[hex(guest)]).toBe(2_200);
    expect(groupAdmittedAt({ ...seatedAgain, controlLog: [] }, guest)).toBe(2_200);
    expect(groupAdmittedAt({ ...refused, seatedAt: {} }, guest), 'logged, not seated').toBeNull();
    const aWeekOn = fold(seatedAgain, [row(GROUP_KIND.ADMIT, owner, { members: [member(other, 0x44)] }, 2_200 + 9 * 86_400)]);
    expect(aWeekOn.seatedAt?.[hex(guest)], 'older than a week and a day: gone').toBeUndefined();
    expect(aWeekOn.seatedAt?.[hex(other)]).toBe(2_200 + 9 * 86_400);
    expect(parseGroupRecord(JSON.parse(JSON.stringify(serializeGroupRecord(seatedAgain)))).seatedAt?.[hex(guest)], 'kept across a reload').toBe(2_200);
  });

  it('GRFB-69: a request is answered by a seat the fold leaves standing — folded again, an old admission of a person who left and asked again takes nothing', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const admit = row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_400);
    const leftWrittenDown = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true }, 1_500);
    const held = fold(start([owner, coadmin], { self: owner }), [admit], [leftWrittenDown]);
    expect(seated(held, guest)).toBe(false);
    const waiting = { ...held, candidates: [{ ...member(guest), at: 1_600, paid: null, signed: true }] };
    const again = foldGroupRows(waiting, [row(GROUP_KIND.PROFILE, coadmin, { name: 'renamed' }, 1_300)]);
    expect(again.refolded, 'folded again from the base').toBe(true);
    expect(seated(again.record, guest)).toBe(false);
    expect(again.record.candidates.map((c: any) => hex(c.groupKey)), 'MEASURED round 214: the old admission took the request away').toEqual([hex(guest)]);
    const back = foldGroupRows(again.record, [row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_700)]).record;
    expect(seated(back, guest)).toBe(true);
    expect(back.candidates).toEqual([]);
  });

  it('GRFB-70: somebody seated whose leave waits may ask to come back — listed; an admission undoes no leave; written down, then admitted, they are back', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const held = fold(start([owner, coadmin], { self: owner, members: [member(guest)] }), [row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 1_500, { roster: undefined })]);
    expect(seated(held, guest), 'seated while the leave waits').toBe(true);
    expect(Object.keys(held.leaving)).toEqual([hex(guest)]);
    const asking = noteGroupCandidate(held, { ...member(guest), signed: true }, { at: 1_600 });
    expect(asking.candidates.map((c: any) => hex(c.groupKey))).toEqual([hex(guest)]);
    expect(noteGroupCandidate(start([owner, coadmin], { members: [member(guest)] }), { ...member(guest), signed: true }, { at: 1_600 }).candidates ?? []).toEqual([]);
    const admittedOnly = fold(asking, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 1_700)]);
    expect(admittedOnly.leaving?.[hex(guest)], 'the leave still waits').toBe(1_500);
    expect(admittedOnly.candidates.map((c: any) => hex(c.groupKey)), 'and the request still asks').toEqual([hex(guest)]);
    const back = fold(asking, [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true }, 1_700)], [row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_710)]);
    expect(seated(back, guest)).toBe(true);
    expect(back.leaving?.[hex(guest)]).toBeUndefined();
    expect(back.candidates).toEqual([]);
  });

  it('GRFB-77: a leave that waits stands against an admission in any read order; written down and admitted again, the person is back in any order', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const base = () => start([owner, coadmin], { self: owner, members: [member(guest)] });
    const leave = row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 1_500, { roster: undefined });
    const coadminAdmit = row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 1_550);
    for (const reads of [[[leave], [coadminAdmit]], [[coadminAdmit], [leave]], [[leave, coadminAdmit]], [[coadminAdmit, leave]]]) {
      const after = fold(base(), ...reads);
      expect(seated(after, guest)).toBe(true);
      expect(after.leaving?.[hex(guest)], 'MEASURED round 216: an admission undid the leave').toBe(1_500);
    }
    const writeDown = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true }, 1_600);
    const readmit = row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_610);
    for (const reads of [[[leave], [writeDown], [readmit]], [[writeDown, readmit], [leave]], [[readmit], [writeDown], [leave]]]) {
      const after = fold(base(), ...reads);
      expect(seated(after, guest), 'back').toBe(true);
      expect(after.leaving?.[hex(guest)], 'no leave waits').toBeUndefined();
    }
  });

  it('GRFB-78: a leave read late, on top of a base its rows spilled into: an admission there undoes it not; its writing down there does', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const leave = row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 1_500, { roster: undefined });
    const snap = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, asOf: {} }, 2_000);
    const spilled = (record: any) => { const { baseAt: _snapshotStamp, ...rest } = groupBaseFromSnapshot(fold(record, [snap]), snap); return rest; };
    const admitted = fold(start([owner, coadmin], { self: owner, members: [member(guest)] }), [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 1_550)]);
    expect(fold(spilled(admitted), [leave]).leaving?.[hex(guest)], 'MEASURED round 216: an admission undid the leave').toBe(1_500);
    const back = fold(start([owner, coadmin], { self: owner, members: [member(guest)] }),
      [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true }, 1_600)], [row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_610)]);
    const late = fold(spilled(back), [leave]);
    expect(seated(late, guest)).toBe(true);
    expect(late.leaving?.[hex(guest)], 'its writing down spent it').toBeUndefined();
  });

  it('GRFB-71: a request is answered by an admission at or after it, not by one before it — whenever this device listed it; its moment survives storage', async () => {
    const { owner, coadmin, guest, other, row, start, fold } = await room();
    const askedEarly = { ...member(guest), at: 1_900, tokenAt: 1_300, paid: true, signed: true };
    const unrelated = { ...member(other), at: 1_900, tokenAt: 1_300, paid: null, signed: true };
    const early = fold({ ...start([owner, coadmin], { self: owner }), candidates: [askedEarly, unrelated] }, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 1_500)]);
    expect(early.candidates.map((c: any) => hex(c.groupKey))).toEqual([hex(other)]);
    const askedLate = { ...member(guest), at: 1_900, tokenAt: 1_700, paid: true, signed: true };
    const late = fold({ ...start([owner, coadmin], { self: owner }), candidates: [askedLate] }, [row(GROUP_KIND.ADMIT, coadmin, { members: [member(guest)] }, 1_500)]);
    expect(late.candidates.map((c: any) => hex(c.groupKey))).toEqual([hex(guest)]);
    expect(noteGroupCandidate(start([owner, coadmin], { self: owner }), { ...member(other), tokenAt: 1_234, signed: true }, { at: 1_900 }).candidates[0].tokenAt).toBe(1_234);
    expect(serializeGroupCandidate(askedEarly).ta).toBe(1_300);
    expect(parseGroupCandidate(serializeGroupCandidate(askedEarly)).tokenAt).toBe(1_300);
    const held = { ...start([owner, coadmin], { self: owner }), candidates: [askedEarly] };
    const again = noteGroupCandidateAsked(held, guest, 1_600);
    expect(groupCandidateAskedAt(again.candidates[0])).toBe(1_600);
    expect([again.candidates[0].tokenAt, again.candidates[0].againAt]).toEqual([1_300, 1_600]);
    expect(parseGroupCandidate(serializeGroupCandidate(again.candidates[0])).againAt).toBe(1_600);
    expect(noteGroupCandidateAsked(again, guest, 1_400)).toBe(again);
  });

  it('GRFB-72: a snapshot answers only the requests of the keys it seats here, asked at or before it — folded again, an old one takes no new request', async () => {
    const { owner, coadmin, self, guest, row, start, fold, foldBase } = await room();
    const snapshot = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, asOf: {} }, 1_400);
    const writtenDown = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true }, 1_500);
    const held = fold(start([owner, coadmin], { self: owner }), [snapshot], [writtenDown]);
    expect(seated(held, guest)).toBe(false);
    const waiting = { ...held, candidates: [{ ...member(guest), at: 1_700, tokenAt: 1_600, paid: true, signed: true }] };
    const again = foldGroupRows(waiting, [row(GROUP_KIND.PROFILE, coadmin, { name: 'renamed' }, 1_300)]);
    expect(again.refolded, 'folded again from the base').toBe(true);
    expect(again.record.candidates.map((c: any) => hex(c.groupKey)), 'MEASURED round 216: the old snapshot took the new request away').toEqual([hex(guest)]);
    const asking = { ...start([owner, coadmin], { self: owner }), candidates: [{ ...member(guest), at: 1_900, tokenAt: 1_350, paid: true, signed: true }] };
    expect(foldBase(asking, [snapshot]).candidates, 'as the base').toEqual([]);
    const leaving = fold(start([owner, coadmin], { self: owner, members: [member(guest)] }), [row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 1_300, { roster: undefined })]);
    const toStay = { ...leaving, candidates: [{ ...member(guest), at: 1_360, tokenAt: 1_350, paid: null, signed: true }] };
    expect(fold(toStay, [snapshot]).candidates.map((c: any) => hex(c.groupKey)), 'a request to stay').toEqual([hex(guest)]);
  });

  it('GRFB-73: a replayed removal dates no key the room did not seat, as the removal itself does not', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const removeUnseated = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null }, 1_500);
    const removed = fold(start([owner, coadmin]), [removeUnseated]);
    expect(removed.removals?.[hex(guest)], 'not dated by the removal').toBeUndefined();
    const replayed = fold(removed, [row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 1_600)]);
    expect(replayed.removals?.[hex(guest)], 'MEASURED round 216: dated by the replay, and a live request spent').toBeUndefined();
  });

  it('GRFB-74: a roster written before its publisher read a departure dates no seat its replay takes out, and answers no request of theirs', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const gone = fold(start([owner, coadmin], { self: owner, members: [member(guest)] }), [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true }, 1_500)]);
    expect(seated(gone, guest)).toBe(false);
    const asking = { ...gone, candidates: [{ ...member(guest), at: 1_700, tokenAt: 1_600, paid: true, signed: true }] };
    const stale = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, asOf: {} }, 1_650);
    const after = fold(asking, [stale]);
    expect(seated(after, guest), 'replayed out again').toBe(false);
    expect(after.candidates.map((c: any) => hex(c.groupKey)), 'MEASURED round 217: answered while seated for a moment').toEqual([hex(guest)]);
    expect(after.seatedAt?.[hex(guest)], 'and not dated by it').toBeUndefined();
  });

  it('GRFB-75: a no answers the request as it stands — its newest ask', async () => {
    const { owner, coadmin, guest, start } = await room();
    const asked = { ...start([owner, coadmin], { self: owner }), candidates: [{ ...member(guest), at: 1_900, tokenAt: 1_300, againAt: 1_700, paid: true, signed: true }] };
    const declined = declineGroupCandidate(asked, guest).candidates[0];
    expect([declined.declined, declined.tokenAt, declined.againAt], 'MEASURED round 218: kept for the older ask, the next pass undid it').toEqual([true, 1_700, undefined]);
  });

  it('GRFB-76: a roster written before its publisher read a departure spends no invite to that person', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const gone = fold(start([owner, coadmin], { self: owner, members: [member(guest)] }), [row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null, leave: true }, 1_500)]);
    const invited = notePendingGroupInvite(gone, { wallet: `0:${hex(guest)}`, keyId: null, name: null, at: 1_600 });
    const stale = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, asOf: {} }, 1_650);
    const after = fold(invited, [stale]);
    expect(seated(after, guest), 'replayed out again').toBe(false);
    expect((after.pendingInvites ?? []).length, 'MEASURED round 218: spent by the moment it was seated').toBe(1);
  });

  it('GRFB-79: a leave older than the snapshot a record is based on waits for nobody — one after it does', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const snap = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, asOf: {} }, 2_000);
    const based = groupBaseFromSnapshot(fold(start([owner, coadmin], { self: owner, members: [member(guest)] }), [snap]), snap);
    const old = fold(based, [row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 1_500, { roster: undefined })]);
    expect(old.leaving?.[hex(guest)], 'MEASURED round 219: written down again by a restored phone, the member out on every device').toBeUndefined();
    const fresh = fold(based, [row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 2_500, { roster: undefined })]);
    expect(fresh.leaving?.[hex(guest)]).toBe(2_500);
  });

  it('GRFB-86: a leave of a room not let into yet says so, and the fold takes nothing from it — whoever its key is since; an unmarked one takes as before', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const seatedAdmin = start([owner, coadmin, guest], { self: owner, members: [member(guest)] });
    const waited = fold(seatedAdmin, [row(GROUP_KIND.LEAVE, guest, { groupKey: guest, waiting: true }, 1_500)]);
    expect(seated(waited, guest), 'marked: nothing taken').toBe(true);
    expect((waited.controlLog ?? []).some((e: any) => e.kind === GROUP_KIND.LEAVE), 'nor logged').toBe(false);
    const unmarked = fold(seatedAdmin, [row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 1_500)]);
    expect(seated(unmarked, guest), 'an admin leave, as before').toBe(false);
    expect(decodeGroupPayload(GROUP_KIND.LEAVE, encodeGroupLeave({ groupKey: guest, sentAt: 1, waiting: true })).waiting).toBe(true);
    expect('waiting' in decodeGroupPayload(GROUP_KIND.LEAVE, encodeGroupLeave({ groupKey: guest, sentAt: 1 }))).toBe(false);
  });

  it('GRFB-87: a marked leave is not kept, so its daily twin of the same identity is folded — whichever is read first; a key that is or was an admin too', async () => {
    const { owner, coadmin, guest, row, start, fold } = await room();
    const seatedAdmin = () => start([owner, coadmin, guest], { self: owner, members: [member(guest)] });
    const marked = row(GROUP_KIND.LEAVE, guest, { groupKey: guest, waiting: true }, 1_500, { seq: 1 });
    const twin = { ...marked, roster: undefined, payload: { groupKey: guest, sentAt: 1_500 } };
    for (const reads of [[[marked], [twin]], [[marked, twin]], [[twin], [marked]]]) {
      const after = fold(seatedAdmin(), ...reads);
      expect(Number(after.leaving?.[hex(guest)] ?? 0), 'MEASURED round 241: the roster lane read first kept the marked copy, and the twin was dropped as held').toBeGreaterThan(0);
    }
    const alone = fold(seatedAdmin(), [marked]);
    expect(seated(alone, guest)).toBe(true);
    expect(alone.leaving?.[hex(guest)]).toBeUndefined();
    expect((alone.controlRows ?? []).some((s: any) => Number(s.kind) === GROUP_KIND.LEAVE)).toBe(false);
  });

  it('GRFB-82: this device\'s own leave from the roster lane is dated by the chain, as its going is — a clock ahead leaves it answered', async () => {
    const { owner, coadmin, row, start, fold } = await room();
    const leave = row(GROUP_KIND.LEAVE, coadmin, { groupKey: coadmin }, 3_000);
    leave.payload = { ...leave.payload, sentAt: 3_020 };
    const record = fold(start([owner, coadmin], { self: coadmin }), [leave]);
    expect(record.leftHere).toBe(true);
    expect(record.leftAt, 'MEASURED round 221: dated by the clock, after its own going — let in again, the other app wrote the leave again').toBe(3_000);
    expect(Number(record.goneAt[hex(coadmin)])).toBe(record.leftAt);
  });

  it('GRFB-83: an own admission taken back leaves seated a person a roster on chain seats — this device lists who every device lists', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const roster = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, name: 'the room' }, 2_000);
    const base = fold(start([owner, coadmin], { self: coadmin }), [roster]);
    expect(seated(base, guest), 'after its base a roster seats nobody [R2.1, round 301]: on no device').toBe(false);
    const held = { ...base, pendingControl: [{ kind: GROUP_KIND.ADMIT, epoch: 20_400, generation: 0, seq: 99, at: 1_900, members: [memberForLog(member(guest))], revert: {} }] };
    const settled = settlePendingControl(held, { rosterRows: [], cleanLanes: new Set(['0.20400']), nowSec: 1_900 + 3_600 });
    expect(settled.reverted.length, 'taken back').toBe(1);
    expect(seated(settled.record, guest), 'this device lists who every device lists: nobody seated the guest').toBe(false);
  });

  it('GRFB-84: an own admission taken back is not kept by a roster or an admission from before the person last went', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const admission = row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_800);
    const roster = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, name: 'the room' }, 2_000);
    const removal = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null }, 2_500);
    const base = fold(start([owner, coadmin], { self: coadmin }), [admission, roster, removal]);
    expect(seated(base, guest), 'removed').toBe(false);
    const held = { ...base, members: [...base.members, member(guest)], pendingControl: [{ kind: GROUP_KIND.ADMIT, epoch: 20_400, generation: 0, seq: 99, at: 2_600, members: [memberForLog(member(guest))], revert: {} }] };
    const settled = settlePendingControl(held, { rosterRows: [], cleanLanes: new Set(['0.20400']), nowSec: 2_600 + 3_600 });
    expect(settled.reverted.length, 'taken back').toBe(1);
    expect(seated(settled.record, guest), 'MEASURED round 224: kept by the roster from before the removal — this device listed one more, and split off at the next key change').toBe(false);
    expect((settled.record.candidates ?? []).some((c: any) => hex(c.groupKey) === hex(guest)), 'back on the waiting list').toBe(true);
  });

  it('GRFB-85: an own admission taken back is not kept by a roster whose writer had not folded the person going', async () => {
    const { owner, coadmin, self, guest, row, start, fold } = await room();
    const admission = row(GROUP_KIND.ADMIT, owner, { members: [member(guest)] }, 1_800);
    const removal = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 0, envelope: null }, 2_500);
    const stale = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, name: 'the room', asOf: {} }, 2_700);
    const base = fold(start([owner, coadmin], { self: coadmin }), [admission, removal, stale]);
    expect(seated(base, guest), 'the stale roster seats nobody who went, on any device').toBe(false);
    const held = { ...base, members: [...base.members, member(guest)], pendingControl: [{ kind: GROUP_KIND.ADMIT, epoch: 20_400, generation: 0, seq: 99, at: 2_600, members: [memberForLog(member(guest))], revert: {} }] };
    const settled = settlePendingControl(held, { rosterRows: [], cleanLanes: new Set(['0.20400']), nowSec: 2_600 + 3_600 });
    expect(settled.reverted.length, 'taken back').toBe(1);
    expect(seated(settled.record, guest), 'MEASURED round 225: kept by a roster that seats the person on no device — this device listed one more').toBe(false);
  });

  it('GRFB-81: a no moved to the newest ask carries no answer the older ask was given', async () => {
    const { owner, coadmin, guest, start } = await room();
    const moved = declineGroupCandidate({ ...start([owner, coadmin], { self: owner }), candidates: [{ ...member(guest), at: 1_900, tokenAt: 1_300, againAt: 1_700, paid: true, signed: true }] }, guest).candidates[0];
    expect([moved.tokenAt, moved.paid], 'MEASURED round 219: "paid" from the older ask, a failed read later, and a press seated a person who had not paid').toEqual([1_700, null]);
    const same = declineGroupCandidate({ ...start([owner, coadmin], { self: owner }), candidates: [{ ...member(guest), at: 1_900, tokenAt: 1_300, paid: true, signed: true }] }, guest).candidates[0];
    expect([same.tokenAt, same.paid], 'asked once: its answer stands').toEqual([1_300, true]);
  });

  it('GRFB-66: this device\'s own admin set dropped as late is said, as its admission is', async () => {
    const { owner, coadmin, row, start, fold } = await room();
    const day = 20_401 * 86_400;
    const inOne = adoptGroupGeneration({ ...start([owner, coadmin], { self: owner }), rosterKeys: { 0: new Uint8Array(32).fill(5), 1: new Uint8Array(32).fill(6) } },
      { epoch: 20_401, generation: 1, key: new Uint8Array(32).fill(7), stamp: [day + 100, 0, hex(coadmin), 1] });
    const handed = fold(inOne, [row(GROUP_KIND.ADMIN, owner, { admins: [owner], owner }, day + 300, { generation: 1, epoch: 20_401 })]);
    expect(handed.admins.map(hex), 'the demotion taken here').toEqual([hex(owner)]);
    const after = foldGroupRowsAgainIfLate(adoptGroupGeneration(handed, { epoch: 20_401, generation: 2, key: new Uint8Array(32).fill(9), stamp: [day + 200, 0, hex(coadmin), 1] }));
    expect(after.admins.map(hex).sort()).toEqual([hex(owner), hex(coadmin)].sort());
    expect(after.lastControlFailure).toMatchObject({ kind: GROUP_KIND.ADMIN, refused: true, late: true });
  });

  it('GRFB-48: a leave written down says so in its row', () => {
    const key = new Uint8Array(32).fill(9);
    expect((decodeGroupPayload(GROUP_KIND.REMOVE, encodeGroupRemove({ groupKey: key, generation: 0, envelope: null, sentAt: 1, leave: true })) as any).leave).toBe(true);
    expect((decodeGroupPayload(GROUP_KIND.REMOVE, encodeGroupRemove({ groupKey: key, generation: 0, envelope: null, sentAt: 1 })) as any).leave).toBe(false);
  });

  it('GRFB-34: a fold again loads the members of kept rows with the pairs of their seats — a snapshot read late over 200 of them is not checked seat by seat', async () => {
    const { owner, coadmin, row, start } = await room();
    const real = await Promise.all(Array.from({ length: 200 }, async (_, i) => {
      const kem = ml_kem768.keygen(new Uint8Array(64).fill((i + 77) & 255));
      return { groupKey: await keyOf(0x30 + i), wallet: `0:${String(i).padStart(64, '0')}`, keyId: null, name: null, x25519PublicKey: x25519.getPublicKey(new Uint8Array(32).fill((i * 5 + 1) & 255)), mlKem768PublicKey: kem.publicKey };
    }));
    let record: any = foldGroupRows(start([owner, coadmin]), [row(GROUP_KIND.ADMIT, owner, { members: real }, 1_000)]).record;
    record = foldGroupRows(record, [row(GROUP_KIND.PROFILE, owner, { name: 'later' }, 3_000)]).record;
    const late = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), ...real], admins: [owner, coadmin], owner }, 2_000);
    const t0 = performance.now();
    const again = foldGroupRows(record, [late]);
    const ms = performance.now() - t0;
    expect(again.refolded).toBe(true);
    expect(ms, 'MEASURED before: a pair check a member — 3.3 s a pass at 1,000').toBeLessThan(120);
  });

  it('GRFB-11: every fold of a pass goes through the kept rows, the walk reads every admin since the base, and a fold again hands every rekey', () => {
    const runtime = code(readFileSync('web/group-runtime.mjs', 'utf8'));
    expect(runtime).not.toMatch(/\bapplyGroupRows\(/);
    expect(runtime.match(/foldGroupRows\(/g)?.length).toBe(4);
    expect(runtime.match(/adminPublicKeys: rosterWriters/g)?.length).toBe(2);
    expect(runtime).toContain('const rosterWriters = groupEverAdmins(current);');
    expect(runtime).toContain('const takeRekeys = (folded) => { if (folded.refolded) rekeys.length = 0; rekeys.push(...folded.rekeys); };');
    expect(runtime).toContain('const rekeys = folded.refolded ? folded.rekeys : [...walked.rekeys, ...folded.rekeys];');
    expect(runtime).toContain('const folded = foldGroupRows(current, rows, { envelopes: walked.envelopes });');
    expect(runtime, 'a fold again of the daily rows keeps the device\'s own writes on top').toContain('current = folded.refolded ? keepPendingOwnWrites(beforeDaily, folded.record) : folded.record;');
    expect(runtime, 'the snapshot applied from its pointer is the base').toContain('current = groupBaseFromSnapshot({ ...foldGroupRows(asGroupBaseRow(current, snap), [snap], { envelopes }).record, snapshotApplied: true }, snap, ownReads);');
    expect(runtime).toMatch(/current = \{ \.\.\.current, baseSeated: \{ generation: Number\(snap\.generation \?\? current\.snapshot\?\.generation \?\? 0\), stamp: current\.baseAt \?\? null \} \};\s*\}\s*\}\s*else if \(!unread && Number\(current\.snapshot\.epoch\) < Number\(today\.epoch\)\) \{/);
    expect(runtime, 'a parked answer is admitted once the room caught up').toContain('await admitParked(id);');
    expect(runtime, 'whom a rekey left out that this device let in after it is owed it').toContain('current = await oweLeftOut(current, rekey, opened.key);');
    expect(runtime, 'only this device\'s own admissions, after the change, in the generation before it').toContain("if (Number(e.kind) !== GROUP_KIND.ADMIT || !(Number(e.stamp?.[0] ?? 0) > after) || Number(e.generation ?? 0) >= Number(rekey.generation)) continue;");
    expect(runtime, 'the owner\'s word moves a device no checkable link moves').toContain('if (fromOwner) return persist(catchUpGroupGeneration(held, offer));');
    expect(runtime, 'a seat under keys that are not this device\'s is said').toContain('if (foreign && !current.seatNotMine) current = { ...current, seatNotMine:');
    expect(runtime, 'a re-cut is tried again after each refusal, three times at most').toContain('const spent = tries >= RECUT_TRIES;');
    expect(runtime, 'an admin\'s device writes leaves down, many in a row').toContain('also: rest.map(([id, at]) => [unhexBytes(id), at]),');
    expect(runtime, 'this device\'s own refused change is its own claim, not its wallet\'s').toContain("const own = Boolean(opened) && groupGenerationClaim(next, opened.generation, opened.key) === 'speculative';");
    expect(runtime, 'an envelope nothing can check: from the owner, or from any admin before the day — and only naming the owner and the admins').toContain('return byOwner || early ? { state: \'ok\', legacy: true } : { state: \'bad\', rule: !handed, legacy: true };');
    expect(runtime, 'a member a change does not reach is told').toContain('current = { ...current, keyLeftOut: { by: hex(rekey.sender), generation: Number(rekey.generation), at: now() } };');
    expect(runtime, 'the generation before the head is read while the head is this device\'s own claim').toContain('if (adoptionEpoch < Number(today.epoch) - 2 && !ownClaim) return [];');
    expect(runtime, 'an admin\'s leave rides its roster lane').toContain('await (viaRoster ? publishRoster : publish)(record, GROUP_KIND.LEAVE,');
    expect(runtime, 'an envelope that will not open holds nothing').not.toContain('rekeyTrouble');
    expect(runtime, 'a parked admission the wallet could not pay waits, doubling').toContain('parkedBackoff.set(groupIdHex, { count, notBefore: now() + Math.min(3_600, 60 * 2 ** Math.min(count - 1, 16)) });');
    expect(runtime, 'nothing is sent before an admin has let this device in').toContain("waiting.code = 'GROUP_NOT_LET_IN';");
    expect(runtime, 'no removal is paid without a press').not.toContain('rejoinLeftOut');
    expect(runtime, 'every rekey is judged by the room\'s rule before its key is taken').toContain('const verdict = await judgeRekey(current, rekey, opened?.key ?? null, { ready, openFailed });');
    expect(runtime, 'a handed generation is checked against the change on chain').toContain('const verdict = await judgeRekey(held, rekey, link.key, { ready: caughtUp, handed: true });');
    expect(runtime, 'nothing is paid for a change the room would refuse').toContain('if (cutReading && unreachable.length > 0) {');
    expect(runtime, 'the generation before the head is one this device holds').toContain('const previousGeneration = Math.max(...held);');
    expect(runtime, 'a parked request is not let in after a removal, unless invited again since').toContain('Math.max(Number(c.at ?? 0), Number(matchPendingGroupInvite(record, c)?.at ?? 0))');
    const app = code(readFileSync('web/app.js', 'utf8'));
    expect(app, 'an admin is told whose key change the room refused, and in which room').toContain(": t('group.keyChangeRefused', { name: groupPersonLabel(by?.wallet ?? null, by?.name ?? null, refusedChange.by), group }), 8000);");
    expect(app, 'a member a key change did not reach is told the way back').toContain("flashWalletIdentityStatus(t('group.leftOutOfKey', {");
    expect(app, 'one snapshot per room a drain').toContain('if (record && groupSelfIsAdmin(record) && !snapshotted.has(owed.groupId)) {');
    expect(app, 'a held room that has not let this device in answers a new invite — of an admin').toContain("if (unseated && secret.admitted !== true && peerThread && !isGroupThread(peerThread) && !isSavedMessagesThread(peerThread) && from && runtime.mayAnswer(String(secret.groupId), from, secret)) {");
    expect(app, 'a private room this device is no longer in says so').toContain("if (readOnly) return group === 'private' ? t('group.notInRoom') : t('composer.readOnlyChannel');");
    expect(app, 'a room this device is no longer in invites nobody to write').toContain('const openers = gone ? [] : saved ?');
    expect(app).toContain("error?.code === 'GROUP_NOT_LET_IN' ? t('group.notLetInYet')");
  });
  it('GRFB-89 (R2.1, round 267 — G5-278): a roster whose asOf names the new owner and not the former folds no handover of the former over the new owner’s later admins row', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, other, self], { members: [member(other)] });
    const handover = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, other, self], owner: coadmin }, 1_000);
    const demote = row(GROUP_KIND.ADMIN, coadmin, { admins: [coadmin, owner, self], owner: coadmin }, 2_000);
    const handed = fold(roomOf(), [handover], [demote]);
    expect(isAdmin(handed, other), 'demoted').toBe(false);
    const stale = row(GROUP_KIND.ROSTER, self, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [coadmin, owner, self], owner: coadmin,
      asOf: { [hex(coadmin)]: { epoch: 20_400, seq: demote.seq, g: 0 } } }, 3_000);
    const record = fold(handed, [stale]);
    expect(hex(record.owner ?? new Uint8Array()), 'the owner').toBe(hex(coadmin));
    expect(isAdmin(record, other), 'the demotion stands').toBe(false);
    expect(isAdmin(record, self), 'the writer an admin still').toBe(true);
    const blind = row(GROUP_KIND.ROSTER, self, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [coadmin, owner, self], owner: coadmin, asOf: {} }, 3_100);
    expect(isAdmin(fold(handed, [blind]), other), 'replayed in order: the demotion stands').toBe(false);
  });
  it('GRFB-90 (R2.1, round 268 — G5-281): an older admins row is not folded over the owner’s later removal of an admin — the new owner’s roster naming only its own lane, nor a co-admin’s roster at all', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, other, self], { members: [member(other)] });
    const handover = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, other, self], owner: coadmin }, 1_000);
    const removal = row(GROUP_KIND.REMOVE, coadmin, { groupKey: other, generation: 0, envelope: null }, 2_000);
    const handed = fold(roomOf(), [handover], [removal]);
    expect(isAdmin(handed, other), 'removed').toBe(false);
    const ownerRoster = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self)], admins: [coadmin, owner, self], owner: coadmin,
      asOf: { [hex(coadmin)]: { epoch: 20_400, seq: removal.seq, g: 0 } } }, 3_000);
    expect(isAdmin(fold(handed, [ownerRoster]), other), 'the removal stands under the owner’s roster').toBe(false);
    const coRoster = row(GROUP_KIND.ROSTER, self, { members: [member(owner), member(coadmin), member(self)], admins: [coadmin, owner, self], owner: coadmin,
      asOf: { [hex(coadmin)]: { epoch: 20_400, seq: removal.seq, g: 0 } } }, 3_100);
    expect(isAdmin(fold(handed, [coRoster]), other), 'the removal stands under a co-admin’s roster').toBe(false);
  });
  it('GRFB-91 (R2.1, round 268): the owner by a hand-back, its roster written by another app of its wallet — its own older handover is not folded over the hand-back its asOf covered', async () => {
    const { owner, coadmin, self, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, self]);
    const handover = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, self], owner: coadmin }, 1_000);
    const handBack = row(GROUP_KIND.ADMIN, coadmin, { admins: [owner, coadmin, self], owner }, 2_000);
    const back = fold(roomOf(), [handover], [handBack]);
    expect(hex(back.owner ?? new Uint8Array()), 'the owner again').toBe(hex(owner));
    const roster = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin, self], owner,
      asOf: { [hex(coadmin)]: { epoch: 20_400, seq: handBack.seq, g: 0 } } }, 3_000);
    expect(hex(fold(back, [roster]).owner ?? new Uint8Array()), 'the owner still the owner').toBe(hex(owner));
  });
  it('GRFB-92 (R2.1, round 269 — G5-282): a roster of an app of the owner’s wallet written before it read the row making its key the owner — the handover or the hand-back folded on top again: the owner still the owner', async () => {
    const { owner, coadmin, self, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, self]);
    const handover = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, self], owner: coadmin }, 1_000);
    const handed = fold(roomOf(), [handover]);
    expect(hex(handed.owner ?? new Uint8Array()), 'the new owner').toBe(hex(coadmin));
    const stale = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin, self], owner, asOf: {} }, 2_000);
    expect(hex(fold(handed, [stale]).owner ?? new Uint8Array()), 'the new owner still the owner').toBe(hex(coadmin));
    const handBack = row(GROUP_KIND.ADMIN, coadmin, { admins: [owner, coadmin, self], owner }, 3_000);
    const back = fold(handed, [handBack]);
    const staleBack = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin, self], owner: coadmin, asOf: {} }, 4_000);
    expect(hex(fold(back, [staleBack]).owner ?? new Uint8Array()), 'the owner still the owner').toBe(hex(owner));
  });
  it('GRFB-121 (R2.1, rounds 302–304 — G5-350, G1-355, G5-356): a device that holds no base takes only a roster of a writer it trusts — the owner\'s word (no key change\'s first), its card\'s writer, its own key\'s — never another admin\'s nobody chose; its pointer unmet, the owner\'s word or its pointer', async () => {
    const { owner, coadmin, self, guest, row, start } = await room();
    const listed = (admins: Uint8Array[], extra: any = {}) => ({ members: [member(owner), member(coadmin), member(self), member(guest)], admins, owner, asOf: {}, ...extra });
    const coKc = row(GROUP_KIND.ROSTER, coadmin, listed([owner, coadmin, guest], { kc: true }), 2_000);
    const coPlain = row(GROUP_KIND.ROSTER, coadmin, listed([owner, coadmin, guest]), 2_100);
    const ownersKc = row(GROUP_KIND.ROSTER, owner, listed([owner, coadmin], { kc: true }), 2_200);
    const owners = row(GROUP_KIND.ROSTER, owner, listed([owner, coadmin]), 2_300);
    const coLater = row(GROUP_KIND.ROSTER, coadmin, listed([owner, coadmin, guest]), 2_600);
    const restore = { ...start([owner, coadmin]), members: [member(self)], awaitingBase: true, rosterUnread: true };
    const based = foldGroupRows(restore, [coKc, coPlain, ownersKc, owners, coLater]).record;
    expect(based.baseAt?.[0], 'MEASURED round 301: the co-admin\'s key change roster its base — the owner\'s plain roster').toBe(2_300);
    expect([isAdmin(based, guest), seated(based, guest), based.awaitingBase ?? false], 'the owner\'s word: seated, no admin').toEqual([false, true, false]);
    const ownersKcLater = row(GROUP_KIND.ROSTER, owner, listed([owner, coadmin], { kc: true }), 2_500);
    expect(foldGroupRows(restore, [owners, ownersKcLater]).record.baseAt?.[0], 'the plain one').toBe(2_300);
    expect(foldGroupRows(restore, [coKc, ownersKc, coLater]).record.baseAt?.[0], 'the owner\'s key change roster').toBe(2_200);
    const selfKc = row(GROUP_KIND.ROSTER, self, listed([owner, coadmin, self], { kc: true }), 2_400);
    const ownKc = foldGroupRows(restore, [coKc, selfKc, coLater]).record;
    expect([ownKc.baseAt?.[0], isAdmin(ownKc, guest)], 'its own key\'s roster; its entry\'s admins').toEqual([2_400, false]);
    const coOnly = foldGroupRows(restore, [coKc, coPlain, coLater]).record;
    expect([Array.isArray(coOnly.baseAt), coOnly.awaitingBase, coOnly.rosterUnread], 'nobody\'s choice: no base').toEqual([false, true, true]);
    const third = await keyOf(0x76);
    const thirds = row(GROUP_KIND.ROSTER, third, listed([owner, coadmin, third]), 2_700);
    const card = { ...start([owner, coadmin, third]), members: [member(self)], awaitingBase: true, invitedBy: hex(coadmin) };
    expect(foldGroupRows(card, [coPlain, thirds]).record.baseAt?.[0], 'its inviter\'s roster').toBe(2_100);
    const unnamed = { ...card, invitedBy: undefined };
    expect(Array.isArray(foldGroupRows(unnamed, [coPlain, thirds]).record.baseAt), 'no inviter, no owner\'s word: no base').toBe(false);
    const handover = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin], owner: coadmin }, 2_800);
    const newOwners = row(GROUP_KIND.ROSTER, coadmin, { ...listed([owner, coadmin, guest]), owner: coadmin }, 2_900);
    const handed = foldGroupRows(restore, [handover, newOwners]).record;
    expect([handed.baseAt?.[0], hex(handed.owner ?? new Uint8Array())], 'the new owner\'s roster; the new owner').toEqual([2_900, hex(coadmin)]);
    const pending = { ...start([owner, coadmin]), members: [member(self)], snapshot: { epoch: 20_400, generation: 0, admin: coadmin, seq: 999, parts: 1 }, snapshotApplied: false };
    const met = foldGroupRows(pending, [owners]).record;
    expect([met.baseAt?.[0], seated(met, guest)], 'MEASURED round 301 (G1-355): marked applied, no base').toEqual([2_300, true]);
  });

  it('GRFB-122 (R2.1, round 303 — G1-360): a pointer whose row is not there — another roster of its writer that lane-day is the base, as the card\'s word; another day\'s is not', async () => {
    const { owner, coadmin, self, guest, row, start } = await room();
    const listed = (admins: Uint8Array[], extra: any = {}) => ({ members: [member(owner), member(coadmin), member(self), member(guest)], admins, owner, asOf: {}, ...extra });
    const sameDay = row(GROUP_KIND.ROSTER, coadmin, listed([owner, coadmin, guest], { kc: true }), 2_000);
    const nextDay = row(GROUP_KIND.ROSTER, coadmin, listed([owner, coadmin]), 2_100, { epoch: 20_401 });
    const card = { ...start([owner, coadmin]), members: [member(self)], snapshot: { epoch: 20_400, generation: 0, admin: coadmin, seq: 7, parts: 1 }, snapshotApplied: false };
    const based = foldGroupRows(card, [sameDay]).record;
    const exact = foldGroupRows({ ...card, snapshot: { ...card.snapshot, seq: sameDay.seq } }, [sameDay]).record;
    const view = (r: any) => [r.baseAt?.[0], r.admins.map(hex).sort(), r.members.map((m: any) => hex(m.groupKey)).sort(), hex(r.owner ?? new Uint8Array())];
    expect(view(based), 'its writer\'s roster of the day: the base, as the card\'s own pointer would be').toEqual(view(exact));
    expect([based.baseAt?.[0], seated(based, guest)], 'based').toEqual([2_000, true]);
    const other = foldGroupRows(card, [nextDay]).record;
    expect(Array.isArray(other.baseAt), 'another day\'s: no pointer\'s').toBe(false);
    const third = await keyOf(0x76);
    const thirds = row(GROUP_KIND.ROSTER, third, listed([owner, coadmin, third]), 2_300, { epoch: 20_401 });
    const dropped = { ...other, snapshotApplied: true, awaitingBase: true, admins: [owner, coadmin, third] };
    const writers = foldGroupRows(dropped, [thirds, nextDay]).record;
    expect(writers.baseAt?.[0], 'the dropped pointer\'s writer\'s roster').toBe(2_100);
    expect(seated(other, guest), 'read while unmet: seats nobody').toBe(false);
    const again = foldGroupRows({ ...other, snapshotApplied: true, awaitingBase: true }, [nextDay]).record;
    expect([again.baseAt?.[0], seated(again, guest)], 'held, and the base').toEqual([2_100, true]);
  });

  it('GRFB-123 (R2.1, round 303 — G1-360): a device that holds no base takes the latest roster of a kind of its head generation — not the room\'s first, not one of another generation', async () => {
    const { owner, coadmin, self, guest, other, row, start } = await room();
    const card = { ...start([owner, coadmin]), members: [member(self)], awaitingBase: true };
    const early = row(GROUP_KIND.ROSTER, owner, { members: [member(owner)], admins: [owner, coadmin], owner, asOf: {} }, 1_000);
    const later = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, asOf: {} }, 2_000);
    const ahead = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(other)], admins: [owner, coadmin], owner, asOf: {} }, 3_000, { generation: 1 });
    const based = foldGroupRows(card, [early, later, ahead]).record;
    expect([based.baseAt?.[0], seated(based, guest), seated(based, other)], 'the later roster of the head generation').toEqual([2_000, true, false]);
    const many = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(self), ...Array.from({ length: 5 }, () => member(guest))], admins: [owner, coadmin], owner, asOf: {} }, 2_500);
    const once = foldGroupRows(card, [many]).record;
    expect(once.members.filter((m: any) => hex(m.groupKey) === hex(guest)).length, 'once').toBe(1);
  });

  it('GRFB-124 (R2.2, round 321 — G5-396): a device that holds no base and knows no owner takes an admins row only from its card\'s writer — a restore, none; the rest are folded on top of its base', async () => {
    const { owner, coadmin, self, guest, row, start } = await room();
    const listed = (admins: Uint8Array[]) => ({ members: [member(owner), member(coadmin), member(self), member(guest)], admins, owner, asOf: {} });
    const owners = row(GROUP_KIND.ROSTER, owner, listed([owner, coadmin]), 2_000);
    const cos = row(GROUP_KIND.ROSTER, coadmin, listed([owner, coadmin]), 2_050);
    const lie = row(GROUP_KIND.ADMIN, coadmin, { admins: [coadmin], owner: coadmin }, 2_100);
    const named = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, guest], owner: null }, 2_200);
    const legacy = (extra: any) => ({ ...start([owner, coadmin]), owner: null, members: [member(self)], ...extra });
    const view = (r: any) => [r.owner ? hex(r.owner) : null, r.admins.map(hex).sort()];
    const card = legacy({ snapshot: { epoch: 20_400, generation: 0, admin: owner, seq: owners.seq, parts: 1 }, snapshotApplied: false, invitedBy: hex(owner) });
    const waiting = foldGroupRows(card, [lie]).record;
    expect(view(waiting), 'before its base: another admin\'s admins row takes nothing').toEqual(view(card));
    const based = foldGroupRows(waiting, [owners]).record;
    expect([based.baseAt?.[0], hex(based.owner ?? new Uint8Array()), isAdmin(based, owner), isAdmin(based, coadmin), seated(based, self)], 'the owner\'s roster its base').toEqual([2_000, hex(owner), true, true, true]);
    expect(isAdmin(foldGroupRows(card, [named]).record, guest), 'its card\'s writer\'s').toBe(true);
    const restore = legacy({ snapshot: { epoch: 20_400, generation: 0, admin: coadmin, seq: cos.seq, parts: 1 }, snapshotApplied: false, memberSince: 1_900 });
    const held = foldGroupRows(restore, [lie, named]).record;
    expect(view(held), 'a restore takes none before its base').toEqual(view(restore));
    const restored = foldGroupRows(held, [cos]).record;
    expect([restored.baseAt?.[0], hex(restored.owner ?? new Uint8Array()), isAdmin(restored, owner)], 'its pointer its base, the owner its owner').toEqual([2_050, hex(owner), true]);
    expect(isAdmin(restored, guest), 'the owner\'s admins row, folded on top of the base').toBe(true);
  });

  it('GRFB-125 (R2.1, round 322 — G5-397): on a device that started knowing no owner the base is folded from that starting state — what it folded before its base folded again on top of it, in the chain\'s order', async () => {
    const { owner, coadmin, self, guest, row, start } = await room();
    const listed = (admins: Uint8Array[]) => ({ members: [member(owner), member(coadmin), member(self), member(guest)], admins, owner, asOf: {} });
    const owners = row(GROUP_KIND.ROSTER, owner, listed([owner, coadmin]), 2_000);
    const cos = row(GROUP_KIND.ROSTER, coadmin, listed([owner, coadmin]), 2_050);
    const legacy = (extra: any) => ({ ...start([owner, coadmin]), owner: null, members: [member(self)], ...extra });
    const room4 = (r: any) => [r.baseAt?.[0], seated(r, owner), seated(r, self), seated(r, guest), isAdmin(r, owner)];
    const rmOwner = row(GROUP_KIND.REMOVE, coadmin, { groupKey: owner, generation: 0, envelope: null }, 2_100);
    const card = legacy({ snapshot: { epoch: 20_400, generation: 0, admin: owner, seq: owners.seq, parts: 1 }, snapshotApplied: false, invitedBy: hex(owner) });
    const based = foldGroupRows(foldGroupRows(card, [rmOwner]).record, [owners]).record;
    expect(room4(based), 'the owner\'s roster its base; the owner stays').toEqual([2_000, true, true, true, true]);
    const coLeave = row(GROUP_KIND.LEAVE, coadmin, { groupKey: coadmin }, 2_100, { roster: undefined });
    const restore = legacy({ snapshot: { epoch: 20_400, generation: 0, admin: coadmin, seq: cos.seq, parts: 1 }, snapshotApplied: false, memberSince: 1_900 });
    const restored = foldGroupRows(foldGroupRows(restore, [coLeave]).record, [cos]).record;
    expect(room4(restored), 'its pointer its base; the leave folded on top of it').toEqual([2_050, true, true, true, true]);
    const inOrder = foldGroupRows(restore, [cos, coLeave]).record;
    const view = (r: any) => [...room4(r), seated(r, coadmin), r.admins.map(hex).sort(), Object.keys(r.leaving ?? {}).sort()];
    expect(view(restored), 'the chain\'s order').toEqual(view(inOrder));
  });

  it('GRFB-126 (R2.1, round 323 — G5-398): on a device that started knowing no owner, the rows it holds from before its base and older than it are folded again on top of the base — the ones its writer had not read taken', async () => {
    const { owner, coadmin, self, guest, other, row, start } = await room();
    const admit = row(GROUP_KIND.ADMIT, coadmin, { members: [member(other)] }, 1_900);
    const owners = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(guest)], admins: [owner, coadmin], owner, asOf: {} }, 2_000);
    const card = { ...start([owner, coadmin]), owner: null, members: [member(self)], snapshotApplied: false, invitedBy: hex(owner),
      snapshot: { epoch: 20_400, generation: 0, admin: owner, seq: owners.seq, parts: 1 } };
    const inOrder = foldGroupRows(card, [admit, owners]).record;
    expect([inOrder.baseAt?.[0], seated(inOrder, other)], 'the chain\'s order: the admission its writer had not read, taken').toEqual([2_000, true]);
    const twoPasses = foldGroupRows(foldGroupRows(card, [admit]).record, [owners]).record;
    expect([twoPasses.baseAt?.[0], seated(twoPasses, other), seated(twoPasses, guest)], 'a pass later, the same').toEqual([2_000, true, true]);
  });

  it('GRFB-127 (R2.1, round 324 — G1-406): a held row the base had read is in the base — not folded again on top, so not refused there, and the key change this device took from it stands', async () => {
    const { owner, coadmin, self, guest, row, start } = await room();
    const rm = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 1, envelope: envelopeFor(1) }, 1_900);
    const owners = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner,
      asOf: { [hex(owner)]: { epoch: 20_400, seq: rm.seq, g: 0 } } }, 2_000, { generation: 1 });
    const card = { ...start([owner, coadmin], { members: [member(guest)] }), owner: null, snapshotApplied: false, invitedBy: hex(owner),
      snapshot: { epoch: 20_400, generation: 1, admin: owner, seq: owners.seq, parts: 1 } };
    const first = foldGroupRows(card, [rm]);
    const stamp = first.record.controlRows.find((s: any) => Number(s.kind) === GROUP_KIND.REMOVE)?.stamp;
    const adopted = adoptGroupGeneration(first.record, { epoch: 20_400, generation: 1, key: new Uint8Array(32).fill(9), stamp });
    expect(currentGroupEpoch(adopted)?.generation, 'the key change taken').toBe(1);
    const based = foldGroupRows(adopted, [owners]).record;
    expect([Array.isArray(based.baseAt), currentGroupEpoch(based)?.generation, seated(based, guest)], 'based, in the new generation').toEqual([true, 1, false]);
  });

  it('GRFB-128 (R2.2, round 325 — G1-407): a removal the base had read, handed again by a later read and refused there as in the base, takes nothing back at a later fold again — the key change this device took from it stands', async () => {
    const { owner, coadmin, self, guest, row, start } = await room();
    const rm = row(GROUP_KIND.REMOVE, owner, { groupKey: guest, generation: 1, envelope: envelopeFor(1) }, 1_900);
    const owners = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner,
      asOf: { [hex(owner)]: { epoch: 20_400, seq: rm.seq, g: 0 } } }, 2_000, { generation: 1 });
    const card = { ...start([owner, coadmin], { members: [member(guest)] }), owner: null, snapshotApplied: false, invitedBy: hex(owner),
      snapshot: { epoch: 20_400, generation: 1, admin: owner, seq: owners.seq, parts: 1 } };
    const first = foldGroupRows(card, [rm]);
    const stamp = first.record.controlRows.find((s: any) => Number(s.kind) === GROUP_KIND.REMOVE)?.stamp;
    const adopted = adoptGroupGeneration(first.record, { epoch: 20_400, generation: 1, key: new Uint8Array(32).fill(9), stamp });
    const based = foldGroupRows(adopted, [owners]).record;
    expect(currentGroupEpoch(based)?.generation, 'based, in the new generation').toBe(1);
    const handed = foldGroupRows(based, [rm]).record;
    expect(currentGroupEpoch(handed)?.generation, 'the copy handed again').toBe(1);
    const leave = row(GROUP_KIND.LEAVE, coadmin, { groupKey: coadmin }, 1_850, { roster: undefined });
    const again = foldGroupRows(handed, [leave]);
    expect([again.refolded, currentGroupEpoch(again.record)?.generation, seated(again.record, guest)], 'folded again, in the new generation').toEqual([true, 1, false]);
  });

  it('GRFB-129 (R2.2, round 326 — G5-404): a refused removal the base had read but the fold judged on top — a withdrawal of its writer older than the base, unread by it, taken before it — is taken back at a fold again; one the base had read whole stays', async () => {
    const generationAfter = async (withdrawalRead: boolean) => {
      const { owner, coadmin, self, guest, other, row, start } = await room();
      const withdraw = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin], owner: null }, 1_850);
      const rm = row(GROUP_KIND.REMOVE, other, { groupKey: guest, generation: 1, envelope: envelopeFor(1) }, 1_900);
      const inviters = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self), member(other)],
        admins: withdrawalRead ? [owner, coadmin] : [owner, coadmin, other], owner,
        asOf: { [hex(other)]: { epoch: 20_400, seq: rm.seq, g: 0 }, [hex(owner)]: { epoch: 20_400, seq: withdrawalRead ? withdraw.seq : 0, g: 0 } } }, 2_000, { generation: 1 });
      const card = { ...start([owner, coadmin, other], { members: [member(guest), member(other)] }), owner: null, snapshotApplied: false, invitedBy: hex(coadmin),
        snapshot: { epoch: 20_400, generation: 1, admin: coadmin, seq: inviters.seq, parts: 1 } };
      const first = foldGroupRows(card, [rm]);
      const stamp = first.record.controlRows.find((s: any) => Number(s.kind) === GROUP_KIND.REMOVE)?.stamp;
      const based = foldGroupRows(adoptGroupGeneration(first.record, { epoch: 20_400, generation: 1, key: new Uint8Array(32).fill(9), stamp }), [inviters]).record;
      expect(currentGroupEpoch(based)?.generation, 'based, in the new generation').toBe(1);
      const handed = foldGroupRows(based, [withdraw, rm]).record;
      expect(handed.controlRows.find((s: any) => Number(s.kind) === GROUP_KIND.REMOVE)?.ok, 'the removal stored refused').toBe(false);
      const again = foldGroupRows(handed, [row(GROUP_KIND.LEAVE, guest, { groupKey: guest }, 1_800, { roster: undefined })]);
      expect(again.refolded).toBe(true);
      return currentGroupEpoch(again.record)?.generation;
    };
    expect(await generationAfter(false), 'judged on top and refused: taken back').toBe(0);
    expect(await generationAfter(true), 'in the base: kept (G1-407)').toBe(1);
  });

  it('GRFB-130 (R2.2, round 326 — G1-410): a removal of this device taken before its base, that the base had read and refused, does not leave it "left" where the base seats it', async () => {
    const { owner, coadmin, self, row, start } = await room();
    const demote = row(GROUP_KIND.ADMIN, owner, { admins: [owner], owner: null }, 1_850);
    const rm = row(GROUP_KIND.REMOVE, coadmin, { groupKey: self, generation: 1, envelope: null }, 1_900);
    const owners = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner], owner,
      asOf: { [hex(owner)]: { epoch: 20_400, seq: demote.seq, g: 0 }, [hex(coadmin)]: { epoch: 20_400, seq: rm.seq, g: 0 } } }, 2_000);
    const card = { ...start([owner, coadmin]), owner: null, snapshotApplied: false, invitedBy: hex(owner),
      snapshot: { epoch: 20_400, generation: 0, admin: owner, seq: owners.seq, parts: 1 } };
    const first = foldGroupRows(card, [rm]).record;
    expect([seated(first, self), Boolean(first.leftAt)], 'removed before its base').toEqual([false, true]);
    const based = foldGroupRows(first, [owners]).record;
    expect([Array.isArray(based.baseAt), seated(based, self), Boolean(based.leftAt), Boolean(based.removedAt)], 'seated, not left').toEqual([true, true, false, false]);
  });

  it('GRFB-120 (R2.2, round 301): the base a device starts from names as admins only the keys it seats and the owner — a card\'s admin it does not seat is no admin', async () => {
    const { owner, coadmin, self, guest, row, start } = await room();
    const snap = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin], owner, asOf: {} }, 2_000);
    const card = { ...start([owner, coadmin, guest]), members: [member(self)], snapshot: { epoch: snap.epoch, generation: 0, admin: coadmin, seq: snap.seq, parts: 1 }, snapshotApplied: false };
    const based = foldGroupRows(card, [snap]).record;
    expect(Array.isArray(based.baseAt), 'the base').toBe(true);
    expect(isAdmin(based, guest), 'not seated by its base: no admin').toBe(false);
    expect([isAdmin(based, owner), isAdmin(based, coadmin)], 'the seated').toEqual([true, true]);
  });

  it('GRFB-93 (R2.1, round 270 — G5-284): a roster of the owner’s key naming another owner is no owner’s word — the owner, the admins and the price stand', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, self], { members: [member(other)] });
    const handover = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, self], owner: coadmin }, 1_000);
    const appoint = row(GROUP_KIND.ADMIN, coadmin, { admins: [coadmin, owner, self, other], owner: coadmin }, 2_000);
    const now = fold(roomOf(), [handover], [appoint]);
    expect(isAdmin(now, other), 'appointed').toBe(true);
    const stale = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin, self], owner, entryFee: '1',
      asOf: { [hex(coadmin)]: { epoch: 20_400, seq: appoint.seq, g: 0 } } }, 3_000);
    const after = fold(now, [stale]);
    expect(hex(after.owner ?? new Uint8Array()), 'the owner').toBe(hex(coadmin));
    expect(isAdmin(after, other), 'the appointment stands').toBe(true);
    expect(after.entryFee ?? null, 'the price stands').toBe(now.entryFee ?? null);
  });

  it('GRFB-94 (R2.1, round 270 — G1-288): an owner’s roster behind what this device’s base had read sets neither the owner nor the admins', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const based = { ...start([owner, coadmin, self], { members: [member(other)] }), baseAsOf: { [hex(owner)]: { epoch: 20_400, seq: 5, g: 0 } }, baseAt: [500, 0, hex(owner), 6] };
    const stale = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, self, other], owner,
      asOf: { [hex(owner)]: { epoch: 20_400, seq: 2, g: 0 } } }, 3_000);
    const after = fold(based, [stale]);
    expect(isAdmin(after, other), 'the demotion stands').toBe(false);
    expect(hex(after.owner ?? new Uint8Array()), 'the owner').toBe(hex(owner));
  });

  it('GRFB-95 (R2.1, round 270 — G1-289): an admin that left and was let in again as a member is no admin under the owner’s roster that read neither row', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, self, other], { members: [member(other)] });
    const leave = row(GROUP_KIND.LEAVE, other, { groupKey: other }, 1_000);
    const back = row(GROUP_KIND.ADMIT, owner, { members: [member(other)] }, 2_000);
    const now = fold(roomOf(), [leave], [back]);
    expect(isAdmin(now, other), 'a member, no admin').toBe(false);
    expect(seated(now, other), 'seated').toBe(true);
    const stale = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, self, other], owner, asOf: {} }, 3_000);
    const after = fold(now, [stale]);
    expect(isAdmin(after, other), 'no admin').toBe(false);
    expect(seated(after, other), 'still seated').toBe(true);
  });
  it('GRFB-96 (R2.1, round 270): the owner by a hand-back, its other app’s roster that read neither row — its own handover folded on top first, then the hand-back after it', async () => {
    const { owner, coadmin, self, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, self]);
    const handover = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, self], owner: coadmin }, 1_000);
    const handBack = row(GROUP_KIND.ADMIN, coadmin, { admins: [owner, coadmin, self], owner }, 2_000);
    const back = fold(roomOf(), [handover], [handBack]);
    expect(hex(back.owner ?? new Uint8Array()), 'the owner again').toBe(hex(owner));
    const sibling = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self)], admins: [owner, coadmin, self], owner, asOf: {} }, 3_000);
    expect(hex(fold(back, [sibling]).owner ?? new Uint8Array()), 'the owner').toBe(hex(owner));
  });
  it('GRFB-98 (R2.1, round 271 — G1-291): a device based ahead of the owner’s other app’s roster — an admin that left, was let in again and named an admin again by the owner stays an admin there, as on every device', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, self, other], { members: [member(other)] });
    const rename = row(GROUP_KIND.PROFILE, owner, { name: 'by the owner' }, 900);
    const leave = row(GROUP_KIND.LEAVE, other, { groupKey: other }, 1_000);
    const back = row(GROUP_KIND.ADMIT, coadmin, { members: [member(other)] }, 2_000);
    const again = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, self, other], owner }, 2_500);
    const stale = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, self, other], owner,
      asOf: { [hex(owner)]: { epoch: 20_399, seq: 9, g: 0 } } }, 3_000);
    const plain = fold(fold(roomOf(), [rename], [leave], [back], [again]), [stale]);
    const based = { ...fold(roomOf(), [rename]), baseAsOf: { [hex(owner)]: { epoch: 20_400, seq: rename.seq, g: 0 } }, baseAt: [950, 0, hex(owner), 1] };
    const basedAfter = fold(fold(based, [leave], [back], [again]), [stale]);
    expect(isAdmin(plain, other), 'an admin on every device').toBe(true);
    expect(isAdmin(basedAfter, other), 'an admin on the based device').toBe(true);
  });

  it('GRFB-99 (R2.1, round 271): a legacy room (no owner) — an admin’s roster naming no owner, written before it read another admin’s demotion, folds that demotion on top again', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const roomOf = () => ({ ...start([owner, coadmin, other], { members: [member(other)] }), owner: null });
    const demote = row(GROUP_KIND.ADMIN, coadmin, { admins: [owner, coadmin], owner: null }, 1_000);
    const now = fold(roomOf(), [demote]);
    expect(isAdmin(now, other), 'demoted').toBe(false);
    const roster = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, other], asOf: {} }, 2_000);
    expect(isAdmin(fold(now, [roster]), other), 'the demotion stands').toBe(false);
  });

  it('GRFB-100 (R2.1, round 271 — G5-286): “behind the base” only over a base the owner’s own key wrote — a co-admin’s card’s asOf is its writer’s word', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const forgedBase = { ...start([owner, coadmin, self], { members: [member(other)] }), admins: [owner, coadmin, self, other],
      baseAsOf: { [hex(owner)]: { epoch: 20_500, seq: 99, g: 0 } }, baseAt: [500, 0, hex(coadmin), 1] };
    const ownerRoster = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, self], owner,
      asOf: { [hex(owner)]: { epoch: 20_400, seq: 3, g: 0 } } }, 3_000);
    expect(pointsAt(fold(forgedBase, [ownerRoster])), 'the owner’s word: the pointer').toBe(hex(owner));
    expect(isAdmin(fold(forgedBase, [ownerRoster]), other), 'after its base a roster names no admin — the owner’s ADMINS row does [R2.1, round 301]').toBe(true);
    const ownersBase = { ...forgedBase, baseAt: [500, 0, hex(owner), 1] };
    expect(pointsAt(fold(ownersBase, [ownerRoster])), 'behind the owner’s own base: no owner’s word').toBeNull();
  });

  it('GRFB-102 (R2.1 rule 3, round 272): an owner’s roster that had not read an admins row this device folded is no owner’s word — it seats; the admins, the price and its mark stand; the owner’s next roster that read it sets them', async () => {
    const { owner, coadmin, self, other, guest, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, self], { members: [member(other)] });
    const demote = row(GROUP_KIND.ADMIN, owner, { admins: [owner, self], owner }, 1_000);
    const now = fold(roomOf(), [demote]);
    expect(isAdmin(now, coadmin), 'demoted').toBe(false);
    const stale = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other), member(guest)], admins: [owner, coadmin, self], owner,
      entryFee: '5', asOf: {} }, 2_000);
    const after = fold(now, [stale]);
    expect(isAdmin(after, coadmin), 'the demotion stands — no admins row folded on top: none was needed').toBe(false);
    expect(after.entryFee ?? null, 'the price stands').toBe(now.entryFee ?? null);
    expect(seated(after, guest), 'after its base a roster seats nobody [R2.1, round 301]').toBe(false);
    expect(pointsAt(after), 'no owner’s word: not the pointer').toBeNull();
    const kept = (after.controlRows ?? []).find((s: any) => Number(s.kind) === GROUP_KIND.ROSTER);
    expect(kept?.ok, 'taken').toBe(true);
    const fresh = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other), member(guest)], admins: [owner, self, other], owner,
      entryFee: '5', asOf: { [hex(owner)]: { epoch: 20_400, seq: demote.seq, g: 0 } } }, 3_000);
    const later = fold(after, [fresh]);
    expect(pointsAt(later), 'the owner’s word: the pointer').toBe(hex(owner));
    expect([isAdmin(later, other), later.entryFee ?? null], 'the admins and the price by their own rows').toEqual([false, now.entryFee ?? null]);
  });

  it('GRFB-103 (R2.1 rule 3, round 272): a departure older than the newest admins row the roster read does not keep it from being the owner’s word', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, self, other], { members: [member(other)] });
    const leave = row(GROUP_KIND.LEAVE, other, { groupKey: other }, 1_000);
    const back = row(GROUP_KIND.ADMIT, owner, { members: [member(other)] }, 2_000);
    const again = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, self, other], owner }, 2_500);
    const now = fold(roomOf(), [leave], [back], [again]);
    expect(isAdmin(now, other), 'an admin again').toBe(true);
    const roster = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, self, other], owner,
      entryFee: '7', asOf: { [hex(owner)]: { epoch: 20_400, seq: again.seq, g: 0 } } }, 3_000);
    const after = fold(now, [roster]);
    expect(pointsAt(after), 'the owner’s word: the pointer').toBe(hex(owner));
    expect(after.entryFee ?? null, 'the price by its own row').toBe(now.entryFee ?? null);
    expect(isAdmin(after, other), 'an admin').toBe(true);
    expect(seated(after, other), 'seated').toBe(true);
  });

  it('GRFB-106 (R2.1 rule 1, round 272): a co-admin’s roster naming itself the owner, having read everything, is no owner’s word', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const now = fold(start([owner, coadmin, self], { members: [member(other)] }), [row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, self], owner }, 1_000)]);
    const claim = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [coadmin, other], owner: coadmin, entryFee: '9',
      asOf: { [hex(owner)]: { epoch: 20_400, seq: 9, g: 0 }, [hex(coadmin)]: { epoch: 20_400, seq: 9, g: 0 } } }, 2_000);
    const after = fold(now, [claim]);
    expect(hex(after.owner ?? new Uint8Array()), 'the owner').toBe(hex(owner));
    expect(isAdmin(after, other), 'no admin').toBe(false);
    expect(isAdmin(after, self), 'still an admin').toBe(true);
    expect(after.entryFee ?? null, 'the price').toBe(now.entryFee ?? null);
  });
  it('GRFB-107 (R2.1 rule 4, round 273 — G1-293): a roster that names no lane the base read is behind it there — a stale owner’s roster that never read the lane an admin was let in again by is no owner’s word', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const based = { ...start([owner, coadmin, self], { members: [member(other)] }),
      baseAsOf: { [hex(owner)]: { epoch: 20_400, seq: 5, g: 0 }, [hex(coadmin)]: { epoch: 20_400, seq: 2, g: 0 } }, baseAt: [500, 0, hex(owner), 6] };
    const members = [member(owner), member(coadmin), member(self), member(other)];
    const stale = row(GROUP_KIND.ROSTER, owner, { members, admins: [owner, coadmin, self, other], owner, asOf: { [hex(owner)]: { epoch: 20_400, seq: 5, g: 0 } } }, 3_000);
    expect(isAdmin(fold(based, [stale]), other), 'no admin').toBe(false);
    const read = row(GROUP_KIND.ROSTER, owner, { members, admins: [owner, coadmin, self, other], owner,
      asOf: { [hex(owner)]: { epoch: 20_400, seq: 5, g: 0 }, [hex(coadmin)]: { epoch: 20_400, seq: 2, g: 0 } } }, 3_100);
    expect(pointsAt(fold(based, [read])), 'the owner’s word: the pointer').toBe(hex(owner));
    expect(pointsAt(fold(based, [stale])), 'no owner’s word').toBeNull();
  });

  it('GRFB-108 (R2.1 rule 4, round 273 — G1-296): a base of this device’s own key is its wallet’s word — a stale owner’s roster behind it sets no admins; another admin’s card’s is the Known', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const based = (by: Uint8Array) => ({ ...start([owner, coadmin, self], { members: [member(other)], self: coadmin }),
      baseAsOf: { [hex(owner)]: { epoch: 20_400, seq: 5, g: 0 } }, baseAt: [500, 0, hex(by), 1] });
    const stale = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, self, other], owner,
      asOf: { [hex(owner)]: { epoch: 20_400, seq: 2, g: 0 } } }, 3_000);
    expect(isAdmin(fold(based(coadmin), [stale]), other), 'its own roster its base: no admin').toBe(false);
    expect(pointsAt(fold(based(self), [stale])), 'another admin’s card: the Known — the owner’s word, its pointer').toBe(hex(owner));
    expect(pointsAt(fold(based(coadmin), [stale])), 'its own roster its base: no owner’s word').toBeNull();
  });

  it('GRFB-109 (R2.1 rule 4, round 273 — G5-288): on an app of the owner’s own wallet a stale owner’s roster behind its card is no owner’s word — not taken, unmarked', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const card = (self_: Uint8Array) => ({ ...start([owner, coadmin, self], { members: [member(other)], self: self_ }),
      baseAsOf: { [hex(owner)]: { epoch: 20_400, seq: 5, g: 0 } }, baseAt: [500, 0, hex(coadmin), 1] });
    const stale = row(GROUP_KIND.ROSTER, owner, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, self, other], owner,
      asOf: { [hex(owner)]: { epoch: 20_400, seq: 2, g: 0 } } }, 3_000);
    const ownersApp = fold(card(owner), [stale]);
    expect(isAdmin(ownersApp, other), 'the owner’s app: no admin').toBe(false);
    expect((ownersApp.controlRows ?? []).find((s: any) => Number(s.kind) === GROUP_KIND.ROSTER)?.w, 'not the owner’s word').toBeUndefined();
    expect(pointsAt(fold(card(self), [stale])), 'a member’s device: the Known — the owner’s word, its pointer').toBe(hex(owner));
    expect(pointsAt(ownersApp), 'the owner’s app: not the pointer').toBeNull();
  });

  it('GRFB-110 (R2.1, round 273 — G1-295): an admin this device holds muted stays muted under a roster that is no owner’s word and lists it', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const roomOf = () => start([owner, coadmin, self, other], { members: [member(other)] });
    const mute = row(GROUP_KIND.MUTE, owner, { groupKey: coadmin, lift: false }, 1_000);
    const now = fold(roomOf(), [mute]);
    expect(isGroupMuted(now, coadmin), 'muted by the owner').toBe(true);
    const snap = row(GROUP_KIND.ROSTER, self, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, self, other], owner,
      muted: [coadmin, other], asOf: { [hex(owner)]: { epoch: 20_400, seq: mute.seq, g: 0 } } }, 2_000);
    const after = fold(now, [snap]);
    expect(isGroupMuted(after, coadmin), 'the owner’s mute stands').toBe(true);
    expect(isGroupMuted(after, other), 'no admin muted by a co-admin’s roster').toBe(false);
  });

  it('GRFB-112 (R1.1, round 273 — G1-294): a roster’s asOf carries what its writer’s base had read where that base is the owner’s or its own key’s — the restored phone’s roster is the owner’s word on a device that read along', async () => {
    const { owner, coadmin, self, other, row, start, fold } = await room();
    const handover = row(GROUP_KIND.ADMIN, owner, { admins: [owner, coadmin, self], owner: coadmin }, 1_000);
    const along = fold(start([owner, coadmin, self], { members: [member(other)] }), [handover]);
    const restored: any = { ...start([owner, coadmin, self], { self: coadmin }), owner: coadmin, rosterSeen: { [hex(coadmin)]: { epoch: 20_400, seq: 3, g: 0 } },
      baseAt: [1_500, 0, hex(coadmin), 2], baseAsOf: { [hex(owner)]: { epoch: 20_400, seq: handover.seq, g: 0 }, [hex(coadmin)]: { epoch: 20_400, seq: 2, g: 0 } } };
    const asOf = groupRosterAsOf(restored);
    expect(asOf[hex(owner)], 'the base’s read').toEqual({ epoch: 20_400, seq: handover.seq, g: 0 });
    expect(asOf[hex(coadmin)]?.seq, 'its own read, the later').toBe(3);
    const roster = row(GROUP_KIND.ROSTER, coadmin, { members: [member(owner), member(coadmin), member(self), member(other)], admins: [owner, coadmin, self, other], owner: coadmin, asOf }, 2_000);
    const after = fold(along, [roster]);
    expect(pointsAt(after), 'the owner’s word: the pointer').toBe(hex(coadmin));
    expect(groupRosterAsOf({ ...restored, baseAt: [1_500, 0, hex(self), 2] })[hex(owner)], 'not carried').toBeUndefined();
    expect(readFileSync('web/group-runtime.mjs', 'utf8')).toContain('    asOf: groupRosterAsOf(record),');
  });
  it('GRFB-118 (R1.3, round 281 — G5-302): a day read whole the day after it stays open — its lane takes rows until then; read whole two days on, it is done', async () => {
    const { owner, start } = await room();
    const record = start([owner]);
    const day = Number(record.epochs[0].epoch);
    const at = (epoch: number) => { const s = epoch * 86_400 + 600; expect(groupEpochFromSeconds(s), 'the clock’s day').toBe(epoch); return s; };
    const nextDay = markGroupEpochsRead(record, record.epochs, at(day + 1));
    expect(nextDay.epochs[0].open, 'the day after: open').toBe(true);
    expect(markGroupEpochsRead(record, record.epochs, at(day)).epochs[0].open, 'its own day: open').toBe(true);
    const done = markGroupEpochsRead(nextDay, nextDay.epochs, at(day + 2));
    expect(done.epochs[0].open, 'two days on: done').toBeUndefined();
    expect(done.epochs[0].read).toBe(true);
  });

});
