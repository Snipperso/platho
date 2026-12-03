import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { beginCell } from '@ton/core';
import { __setLaneGenerationCodeForTests, __resetLaneGenerationCodeOverridesForTests } from '../web/shard-address.mjs';
import { createGroupRuntime, GROUP_LEFT_READ_S, GROUP_ROSTER_HORIZON_DAYS } from '../web/group-runtime.mjs';
import { createGroupRequestQueue, createMemoryGroupRecordStore } from '../web/group-record-store.mjs';
import { groupLeaveReadGenerations, adoptGroupGeneration, currentGroupEpoch, groupCandidatesWaiting, parseGroupCandidate, serializeGroupCandidate, groupOwnerKey, groupRecoveryEntry, groupsRecoverySecret, isGroupAdmin, serializeGroupRecord, GROUP_CONTROL_ABANDON_S, groupSeatedInTime, groupKeyPrint, groupDayPrint, groupRowDigest, dropGroupGeneration, groupOwnerWallet, snapshotForRevert, snapshotFromRevert, isGroupOwner } from '../web/group-store.mjs';
import {
  GROUP_KIND, GROUP_HIDE_EXCERPT_MAX, decodeGroupPayload, encodeGroupAdmit, encodeGroupInviteToken, encodeGroupRoster, parseGroupInviteToken, parseGroupJoinToken,
  sealGroupRekeyEnvelope, groupCapsulePlan, encodeGroupAdmins,
} from '../web/group-protocol.mjs';
import { groupMemberPublicKey, groupMemberSeed, groupRosterKey, isValidGroupKey, signGroupJoin, verifyGroupJoin, verifyGroupOwnerSeal, signGroupOwnerSeal } from '../web/crypto/group-lane.mjs';
import { x25519 } from '../web/vendor/@noble/curves/ed25519.js';
import { ml_kem768 } from '../web/vendor/@noble/post-quantum/ml-kem.js';


const CLOCK = 1_800_000_000;
const DUMMY_CELL = beginCell().storeUint(0x5a5a, 16).endCell().toBoc().toString('base64');
beforeAll(() => {
  __setLaneGenerationCodeForTests('record', 18, DUMMY_CELL);
  __setLaneGenerationCodeForTests('vault', 18, DUMMY_CELL);
});
afterAll(() => { __resetLaneGenerationCodeOverridesForTests(); });
const bytes = (fill: number, length = 32) => new Uint8Array(length).fill(fill);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unhex = (s: string) => new Uint8Array(Buffer.from(s, 'hex'));

function identityFor(fill: number) {
  const kem = ml_kem768.keygen(new Uint8Array(64).fill(fill));
  const xSecret = bytes(fill ^ 0x5A);
  return {
    vaultSeed: bytes(fill),
    wallet: `0:${String(fill).padStart(2, '0').repeat(32).slice(0, 64)}`,
    keyId: `key-${fill}`,
    name: `member-${fill}`,
    x25519SecretKey: xSecret,
    x25519PublicKey: x25519.getPublicKey(xSecret),
    mlKem768SecretKey: kem.secretKey,
    mlKem768PublicKey: kem.publicKey,
  };
}

async function signedAsk(who: any, groupId: Uint8Array) {
  const memberSeed = await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId });
  return {
    groupKey: groupMemberPublicKey(memberSeed), wallet: who.wallet, keyId: who.keyId, name: who.name,
    x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey,
    signature: signGroupJoin({ memberSeed, groupId, wallet: who.wallet, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey }),
  };
}

const notReplaced = (after: any, before: any, message?: string) => {
  const ownerKey = before?.owner instanceof Uint8Array ? before.owner : (before?.admins ?? []).length === 1 ? before.admins[0] : null;
  const owner = ownerKey instanceof Uint8Array ? Buffer.from(ownerKey).toString('hex') : null;
  const strip = (r: any) => {
    const { ownerSeal: _seal, ...rest } = r ?? {};
    return { ...rest, members: (rest.members ?? []).map((m: any) => (owner && m?.groupKey instanceof Uint8Array && Buffer.from(m.groupKey).toString('hex') === owner ? { ...m, wallet: null } : m)) };
  };
  expect(strip(after), message).toEqual(strip(before));
};

function runtimeFor(identity: any, extra: any = {}) {
  const sent: any[] = [];
  const store = extra.store ?? createMemoryGroupRecordStore();
  const runtime = createGroupRuntime({
    store,
    identity,
    send: async (messages: any[]) => { sent.push(...messages); },
    vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
    readMessagesWithSource: async () => [],
    readStates: async () => new Map(),
    publishValue: 19_100_000n,
    now: () => CLOCK,
    boundary: Math.floor(CLOCK / 86_400),
    random: (n: number) => new Uint8Array(n).fill(0x5C),
    ...extra,
  });
  return { runtime, sent, store };
}

let legacyRooms = 0;
async function legacyRoom(device: { runtime: any; store: any }, identity: any, name: string) {
  legacyRooms += 1;
  const groupId = new Uint8Array(32).fill(0x60 + (legacyRooms % 32));
  const key = new Uint8Array(32).fill(0x9a);
  const epoch = Math.floor(CLOCK / 86_400);
  const rosterKey = await groupRosterKey({ key, groupId, generation: 0 });
  const memberSeed = await groupMemberSeed({ vaultSeed: identity.vaultSeed, groupId });
  const self = groupMemberPublicKey(memberSeed);
  const me = { groupKey: self, wallet: identity.wallet ?? null, keyId: identity.keyId ?? null, name: identity.name ?? null,
    x25519PublicKey: identity.x25519PublicKey ?? null, mlKem768PublicKey: identity.mlKem768PublicKey ?? null };
  const { createGroupRecord, serializeGroupRecord } = await import('../web/group-store.mjs');
  const record: any = createGroupRecord({ founding: { groupId, key, epoch, generation: 0, rosterKey }, name, self, members: [me], admins: [self], owner: self, openedAt: CLOCK });
  record.ownerSeal = { o: hex(self), w: identity.wallet, s: hex(signGroupOwnerSeal({ memberSeed, groupId, wallet: identity.wallet })) };
  await device.store.put(hex(groupId), serializeGroupRecord(record));
  await device.runtime.load();
  return device.runtime.get(hex(groupId));
}

async function chainShows(device: { runtime: any; store: any }, id: string) {
  const held = device.runtime.get(id);
  const head = currentGroupEpoch(held);
  await device.store.put(id, serializeGroupRecord(adoptGroupGeneration(held, { epoch: head.epoch, generation: head.generation, key: head.key, stamp: null })));
  await device.runtime.load();
}

async function ownRowsShown(device: { runtime: any; store: any }, id: string) {
  await device.store.put(id, serializeGroupRecord({ ...device.runtime.get(id), pendingControl: [] }));
  await device.runtime.load();
}

describe('GROUP-RUNTIME — the sequences', () => {
  it('GR-RESTORE-01: a room planted from its recovery entry on its founder\'s other device has its founder in it — never "0 in the group"; an earlier build\'s plant is healed', async () => {
    const founder = identityFor(0x31);
    const { runtime } = runtimeFor(founder);
    const room = await runtime.create({ name: 'Platho official' });
    const entry = groupRecoveryEntry(room)!;
    const other = runtimeFor(founder);
    const planted = await other.runtime.adopt(groupsRecoverySecret(entry));
    expect(planted.members.map((m: any) => [hex(m.groupKey), m.wallet]), 'MEASURED before (2026-10-15): "0 in the group" in the founder\'s own room')
      .toEqual([[hex(room.self), founder.wallet]]);
    expect(hex(groupOwnerKey(planted)!)).toBe(hex(room.self));
    const guest = runtimeFor(identityFor(0x32));
    const invited = await guest.runtime.adopt(runtime.secretFor(hex(room.groupId)));
    expect(invited.members.some((m: any) => hex(m.groupKey) === hex(invited.self)), 'a guest is no member before an admin admits them').toBe(false);
    expect(invited.members.map((m: any) => [hex(m.groupKey), m.wallet]), 'the inviter is: a bare seat until a roster fills it').toEqual([[hex(room.self), null]]);
    const store = createMemoryGroupRecordStore();
    const earlier = runtimeFor(founder, { store });
    const plantedBefore = await earlier.runtime.adopt(groupsRecoverySecret(entry));
    const id = hex(plantedBefore.groupId);
    const row = (await store.list()).find((r: any) => JSON.stringify(r).includes(id));
    await store.put(id, { ...row, members: [] });
    const reopened = runtimeFor(founder, { store });
    const [healed] = await reopened.runtime.load();
    expect(healed.members.map((m: any) => hex(m.groupKey)), 'healed at the load').toEqual([hex(room.self)]);
    const [again] = await runtimeFor(founder, { store }).runtime.load();
    expect(again.members.length, 'once: written, not added again').toBe(1);
  });

  it('GR-KC-01 (R4.1): no card points at the roster of this device\'s own key change, in any room — the next invite writes one', async () => {
    for (const legacy of [true, false]) {
      const owner = identityFor(legacy ? 0x46 : 0x47);
      const device = runtimeFor(owner);
      const record = legacy ? await legacyRoom(device, owner, 'kc') : await device.runtime.create({ name: 'kc' });
      const id = hex(record.groupId);
      const guest = await signedAsk(identityFor(legacy ? 0x48 : 0x49), record.groupId);
      await device.runtime.admit(id, [guest]);
      await ownRowsShown(device, id);
      await device.runtime.remove(id, guest.groupKey);
      const held = device.runtime.get(id).snapshot;
      expect(held?.kc, `${legacy ? 'legacy' : 'rooted'}: its key change\'s own roster, marked`).toBe(true);
      expect(device.runtime.snapshotPlan(id), `${legacy ? 'legacy' : 'rooted'}: not fresh`).not.toBeNull();
    }
  });

  it('GR-01: a new group has its creator as its only member and its only admin', async () => {
    const { runtime } = runtimeFor(identityFor(0x21));
    const record = await runtime.create({ name: 'the kitchen' });
    expect(record.name).toBe('the kitchen');
    expect('sizeHint' in record, 'a record carries no size hint any more').toBe(false);
    expect(record.members.length).toBe(1);
    expect(isGroupAdmin(record, record.self)).toBe(true);
    const reloaded = await runtime.load();
    expect(reloaded.length).toBe(1);
    expect(hex(reloaded[0].groupId)).toBe(hex(record.groupId));
    expect(hex(reloaded[0].epochs[0].key)).toBe(hex(record.epochs[0].key));
  });

  it('GR-02: an invite carries the key and a pointer, costs no roster, and the invitee answers with a token — not a lane write', async () => {
    const inviter = identityFor(0x21);
    const guest = identityFor(0x22);
    const { runtime, sent } = runtimeFor(inviter);
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);

    const secret = runtime.secretFor(id);
    expect(Object.keys(secret).sort()).toEqual(['admins', 'at', 'epoch', 'generation', 'groupId', 'inviter', 'key', 'name', 'ownerSeal', 'refused', 'root', 'rosterKey', 'snapshot']);
    expect(secret.refused).toEqual([]);
    expect(secret.at).toBe(CLOCK);
    expect(secret.key).toBe(hex(record.epochs[0].key));

    const noted = await runtime.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name });
    expect(sent.length, 'a note is not a message').toBe(0);
    expect(noted.pendingInvites.length).toBe(1);
    expect(noted.members.length, 'and nobody is in the roster who has not arrived').toBe(1);

    const guestSide = runtimeFor(guest);
    const adopted = await guestSide.runtime.adopt(secret);
    expect(hex(adopted.groupId)).toBe(hex(record.groupId));
    expect(adopted.epochs.length).toBe(1);
    expect(adopted.epochs[0].epoch).toBe(record.epochs[0].epoch);
    expect(guestSide.sent.length, 'joining writes nothing to any lane').toBe(0);
    const token = parseGroupJoinToken(guestSide.runtime.joinTokenFor(id))!;
    expect(token.groupId).toBe(id);
    expect(hex(token.groupKey)).toBe(hex(adopted.self!));
    expect(token.wallet).toBe(guest.wallet);
    expect(hex(token.mlKem768PublicKey!), 'with the keys a rekey must wrap to').toBe(hex(guest.mlKem768PublicKey));
  });

  it('GR-02B: the admin\'s device admits the candidate it invited at once, and lists anyone else for a person to decide', async () => {
    const admin = identityFor(0x24);
    const invited = identityFor(0x25);
    const stranger = identityFor(0x26);
    const { runtime, sent } = runtimeFor(admin);
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    await runtime.noteInvite(id, { wallet: invited.wallet, keyId: invited.keyId, name: invited.name });
    const secret = runtime.secretFor(id);
    const tokenOf = async (who: any) => { const side = runtimeFor(who); await side.runtime.adopt(secret); return parseGroupJoinToken(side.runtime.joinTokenFor(id))!; };
    sent.length = 0;

    const after = await runtime.noteCandidate(id, await tokenOf(invited));
    expect(sent.length, 'one roster payload').toBe(1);
    expect(after.members.map((m: any) => m.wallet)).toContain(invited.wallet);
    expect(after.pendingInvites.length, 'the invite is spent once it is answered').toBe(0);
    expect(after.candidates.length).toBe(0);

    sent.length = 0;
    const waiting = await runtime.noteCandidate(id, await tokenOf(stranger));
    expect(sent.length, 'nothing is published for a candidate').toBe(0);
    expect(waiting.members.map((m: any) => m.wallet)).not.toContain(stranger.wallet);
    expect(waiting.candidates.map((c: any) => c.wallet)).toEqual([stranger.wallet]);
    expect((await runtime.noteCandidate(id, await tokenOf(stranger))).candidates.length, 'noted once').toBe(1);

    const seated = await runtime.admit(id, waiting.candidates);
    expect(seated.members.map((m: any) => m.wallet)).toContain(stranger.wallet);
    expect(seated.candidates.length).toBe(0);

    const bystander = runtimeFor(identityFor(0x27));
    await bystander.runtime.adopt(secret);
    const untouched = await bystander.runtime.noteCandidate(id, await tokenOf(stranger));
    expect(untouched!.candidates.length).toBe(0);
    expect(bystander.sent.length).toBe(0);
  });

  it('GR-03: a device that is not an admin may not invite, admit, remove or name admins', async () => {
    const { runtime } = runtimeFor(identityFor(0x33));
    const record = await runtime.create({ name: 'not yours' });
    runtime.get(hex(record.groupId))!.admins = [];
    const id = hex(record.groupId);
    await expect(runtime.noteInvite(id, { wallet: '0:aa' })).rejects.toThrow(/admin/);
    await expect(runtime.remove(id, bytes(0x99))).rejects.toThrow(/admin/);
    await expect(runtime.setAdmins(id, [])).rejects.toThrow(/admin/);
    await expect(runtime.admit(id, [])).rejects.toThrow(/admin/);
  });

  it('GR-04: a removal is planned whole, and it always reissues the key', async () => {
    const admin = identityFor(0x41);
    const guest = identityFor(0x42);
    const { runtime, store, sent } = runtimeFor(admin);
    const record = await runtime.create({ name: 'the room' });
    const guestSeed = await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: record.groupId });
    const guestKey = groupMemberPublicKey(guestSeed);
    await runtime.admit(hex(record.groupId), [{
      groupKey: guestKey, wallet: guest.wallet, keyId: guest.keyId, name: guest.name,
      x25519PublicKey: guest.x25519PublicKey, mlKem768PublicKey: guest.mlKem768PublicKey,
    }]);

    const plan = runtime.plan(hex(record.groupId), guestKey);
    expect(plan.stays.length).toBe(1);
    expect(plan.wrappable.length).toBe(1);
    expect(plan.envelopeBytes).toBe(44 + 1156);
    expect(plan.generation).toBe(1);
    expect(plan.snapshotCapsules.count, 'and the new generation\'s roster after it').toBeGreaterThan(0);

    await ownRowsShown({ runtime, store }, hex(record.groupId));
    const removed = await runtime.remove(hex(record.groupId), guestKey);
    expect(removed.members.length).toBe(1);
    expect(removed.epochs.length, 'a second generation in the window').toBe(2);

    const admin2 = identityFor(0x43);
    const second = runtimeFor(admin2);
    const room = await second.runtime.create({ name: 'the room' });
    const otherSeed = await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: room.groupId });
    const otherKey = groupMemberPublicKey(otherSeed);
    await second.runtime.admit(hex(room.groupId), [{
      groupKey: otherKey, wallet: guest.wallet, keyId: guest.keyId, name: guest.name,
      x25519PublicKey: guest.x25519PublicKey, mlKem768PublicKey: guest.mlKem768PublicKey,
    }]);
    await ownRowsShown(second, hex(room.groupId));
    const cut = await second.runtime.remove(hex(room.groupId), otherKey);
    expect(cut.epochs.length).toBe(2);
    expect(cut.epochs[1].generation).toBe(1);
    expect(hex(cut.epochs[1].key)).not.toBe(hex(cut.epochs[0].key));
    void sent;
  });

  it('GR-05: a sync that reads a removal opens its envelope and adopts the new generation', async () => {
    const stays = identityFor(0x52);
    const admin = identityFor(0x51);
    const seeded = runtimeFor(admin);
    const record = await seeded.runtime.create({ name: 'the room' });
    const staysKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: stays.vaultSeed, groupId: record.groupId }));
    const adminKey = record.self!;

    const newKey = bytes(0x7E);
    const envelope = await sealGroupRekeyEnvelope({
      groupId: record.groupId,
      generation: 1,
      newKey,
      members: [
        { groupKey: staysKey, x25519PublicKey: stays.x25519PublicKey, mlKem768PublicKey: stays.mlKem768PublicKey },
        { groupKey: adminKey, x25519PublicKey: admin.x25519PublicKey, mlKem768PublicKey: admin.mlKem768PublicKey },
      ],
    });

    const store = createMemoryGroupRecordStore();
    const staysSide = createGroupRuntime({
      store,
      identity: stays,
      send: async () => {},
      vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
      publishValue: 19_100_000n,
      now: () => CLOCK,
      random: (n: number) => new Uint8Array(n).fill(0x5C),
      lane: {
        buckets: async () => [],
        rosterBuckets: async () => [],
        readRoster: async () => [],
        readSnapshot: async () => null,
        read: async () => [{
          address: '0:' + '11'.repeat(32),
          epoch: record.epochs[0].epoch,
          generation: 0,
          seq: '1',
          kind: GROUP_KIND.REMOVE,
          roster: true,
          senderGroupKey: adminKey,
          payload: { groupKey: bytes(0x53), generation: 1, envelope, sentAt: CLOCK },
        }],
      },
    });
    await store.put(hex(record.groupId), JSON.parse(JSON.stringify(
      (await import('../web/group-store.mjs')).serializeGroupRecord({
        ...record,
        self: staysKey,
        members: [{ groupKey: staysKey, wallet: stays.wallet, keyId: stays.keyId, name: stays.name, x25519PublicKey: stays.x25519PublicKey, mlKem768PublicKey: stays.mlKem768PublicKey }],
        admins: [adminKey],
      }),
    )));
    await staysSide.load();
    const passes = await staysSide.sync();
    expect(passes.length, 'the rekey is followed at once: a second pass reads the new generation [2026-11-13]').toBe(2);
    const window = passes[0].record.epochs;
    expect(window.length, 'the new generation joined the window beside the old one').toBe(2);
    expect(window[1].generation).toBe(1);
    expect(hex(window[1].key), 'and it is the key the envelope carried').toBe(hex(newKey));
  });

  it('GR-05B: the door follows the generation — a group is usable before the flip, and moves with the lane', async () => {
    const vaultRouting = vi.fn(async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }));
    const pre = runtimeFor(identityFor(0x81), { vaultRouting, boundary: Math.floor(CLOCK / 86_400) + 10 });
    const record = await pre.runtime.create({ name: 'before the flip' });
    await pre.runtime.say(hex(record.groupId), 'hello, generation seventeen');
    expect(pre.sent.length).toBe(1);
    expect(vaultRouting, 'the direct door needs no vault at all').not.toHaveBeenCalled();

    const post = runtimeFor(identityFor(0x82), { boundary: Math.floor(CLOCK / 86_400) });
    const room = await post.runtime.create({ name: 'after the flip' });
    await post.runtime.say(hex(room.groupId), 'hello, generation eighteen');
    expect(post.sent.length).toBe(1);
    expect(String(post.sent[0].address).toLowerCase()).toBe(`0:${'aa'.repeat(32)}`);
  });

  it('GR-06: leaving does not rekey, and the record keeps what it holds', async () => {
    let clock = CLOCK;
    const { runtime, sent } = runtimeFor(identityFor(0x61), { now: () => clock });
    const record = await runtime.create({ name: 'the kitchen' });
    sent.length = 0;
    const after = await runtime.leave(hex(record.groupId));
    expect(sent.length, 'one message: "I am gone"').toBe(1);
    expect(after.leftAt).toBe(CLOCK);
    expect(after.epochs.length, 'no rekey — the key stays exactly where it was').toBe(1);
    expect(hex(after.epochs[0].key)).toBe(hex(record.epochs[0].key));
    expect((await runtime.sync()).length, 'read for GROUP_LEFT_READ_S after the leave').toBe(1);
    expect(sent.length, 'nothing published from a left room').toBe(1);
    expect(after.leaveSent, 'the generation it went into, kept').toEqual({ generation: 0, at: CLOCK });
    clock = CLOCK + GROUP_LEFT_READ_S + 1;
    expect((await runtime.sync()).length, 'its leave not read back: read on').toBe(1);
    expect(sent.length, 'and nothing written again within the generation').toBe(1);
    clock = CLOCK + GROUP_CONTROL_ABANDON_S + 1;
    expect((await runtime.sync()).length, 'given up after the week').toBe(0);
  });

  it('GR-08: the room\'s picture is published once, pointed at by the roster, and outlives the next roster', async () => {
    const admin = identityFor(0x31);
    const { runtime, sent } = runtimeFor(admin);
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    sent.length = 0;

    const image = new Uint8Array(40_000);
    for (let i = 0; i < image.length; i += 1) image[i] = (i * 17) & 0xff;
    const after = await runtime.setAvatar(id, { bytes: image, width: 256, height: 256 });

    expect(sent.length, 'two parts and the roster that points at them').toBe(3);
    expect(after.avatar.parts).toBe(2);
    expect(after.avatar.epoch).toBe(record.epochs[0].epoch);
    expect(after.avatar.seq, 'an empty lane starts at one').toBe(1);
    expect(after.avatar.hash).toBe(Buffer.from(await crypto.subtle.digest('SHA-256', image)).toString('hex'));
    expect(after.avatar.width).toBe(256);

    const guest = identityFor(0x32);
    const guestKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: record.groupId }));
    const admitted = await runtime.admit(id, [{ groupKey: guestKey, wallet: guest.wallet, keyId: guest.keyId }]);
    expect(admitted.avatar).toEqual(after.avatar);

    const bystander = runtimeFor(identityFor(0x33));
    await bystander.runtime.adopt(runtime.secretFor(id));
    await expect(bystander.runtime.setAvatar(id, { bytes: image, width: 8, height: 8 })).rejects.toThrow(/admin/);
  });

  it('GR-09: a removal in a group of 50 is TWO capsules and the new roster after them, and the plan says so before anything is signed', async () => {
    const admin = identityFor(0x71);
    const { runtime, store, sent } = runtimeFor(admin);
    const record = await runtime.create({ name: 'fifty' });
    const id = hex(record.groupId);
    const others = [];
    for (let i = 0; i < 49; i += 1) {
      const who = identityFor(0x90 + i);
      others.push({
        groupKey: groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId })),
        wallet: who.wallet, keyId: who.keyId, name: who.name,
        x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey,
      });
    }
    sent.length = 0;
    await runtime.admit(id, others);
    expect(sent.length, 'a delta, not the roster').toBe(3);
    const victim = others[0];
    const plan = runtime.plan(id, victim.groupKey);
    expect(plan.wrappable.length).toBe(48 + 1);
    expect(plan.envelopeBytes).toBe(44 + 49 * 1156);
    expect(plan.capsules.count, 'the envelope needs two private-shaped capsules').toBe(2);
    expect(plan.snapshotCapsules.count, 'the new generation\'s roster of 49').toBeGreaterThan(0);
    sent.length = 0;
    await ownRowsShown({ runtime, store }, id);
    const after = await runtime.remove(id, victim.groupKey);
    expect(sent.length, 'what the plan said').toBe(plan.capsules.count + plan.snapshotCapsules.count);
    expect(sent.slice(0, 2).map((m: any) => m.seq)).toEqual([4, 5]);
    expect(sent.slice(0, 2).map((m: any) => m.sizeClass)).toEqual([32, 32]);
    expect(after.members.length).toBe(49);
    expect(after.epochs[after.epochs.length - 1].generation).toBe(1);
  }, 60_000);

  it('GR-10: a snapshot is taken when stale and pointed at by the invite; an admission is one delta capsule', async () => {
    const admin = identityFor(0x41);
    const { runtime, sent, store } = runtimeFor(admin);
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    expect(record.snapshot).toBeNull();
    expect(Object.keys(record.rosterKeys)).toEqual(['0']);

    await runtime.sync();
    sent.length = 0;
    const withSnapshot = await runtime.ensureSnapshot(id);
    expect(sent.length).toBe(1);
    expect(withSnapshot.snapshot).toMatchObject({ epoch: record.epochs[0].epoch, generation: 0, seq: 1, parts: 1 });
    expect(hex(withSnapshot.snapshot!.admin)).toBe(hex(record.self!));
    await runtime.ensureSnapshot(id);
    expect(sent.length, 'fresh: nothing published').toBe(1);
    expect(runtime.snapshotPlan(id), 'and the dialog is told there is nothing to pay').toBeNull();

    const secret = runtime.secretFor(id);
    expect(secret.rosterKey).toBe(hex(record.rosterKeys['0']));
    expect(secret.snapshot).toEqual({ epoch: record.epochs[0].epoch, generation: 0, admin: hex(record.self!), seq: 1, parts: 1 });

    sent.length = 0;
    for (let i = 0; i < 16; i += 1) {
      const who = identityFor(0xa0 + i);
      await runtime.admit(id, [{ groupKey: groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId })), wallet: who.wallet, keyId: who.keyId, name: who.name, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey }]);
    }
    expect(sent.length, 'sixteen admissions, sixteen single capsules').toBe(16);
    expect(sent.every((m: any) => m.sizeClass <= 2)).toBe(true);
    expect(runtime.get(id)!.admitsSinceSnapshot).toBe(16);
    expect(runtime.snapshotPlan(id)!.count, 'seventeen members: one capsule of snapshot').toBe(1);
    sent.length = 0;
    await ownRowsShown({ runtime, store }, id);
    const renewed = await runtime.ensureSnapshot(id);
    expect(sent.length).toBe(1);
    expect(renewed.admitsSinceSnapshot).toBe(0);
    expect(renewed.snapshot!.seq, 'the snapshot sits after the sixteen deltas in the roster lane').toBe(18);
  });

  it('GR-11: a newcomer\'s first pass reads the snapshot the invite pointed at, then every admission after it', async () => {
    const admin = identityFor(0x43);
    const guest = identityFor(0x44);
    const other = identityFor(0x45);
    const seeded = runtimeFor(admin);
    const record = await seeded.runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    await seeded.runtime.sync();
    const withSnapshot = await seeded.runtime.ensureSnapshot(id);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    const otherMember = { groupKey: otherKey, wallet: other.wallet, keyId: other.keyId, name: other.name, x25519PublicKey: other.x25519PublicKey, mlKem768PublicKey: other.mlKem768PublicKey };

    const served = { snapshotReads: 0, rosterReads: 0, ownReads: 0 };
    const guestKey = hex(groupMemberPublicKey(await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: record.groupId })));
    const snapshotRow = {
      address: '0:' + '11'.repeat(32), epoch: withSnapshot.snapshot!.epoch, generation: 0, seq: 1, kind: GROUP_KIND.ROSTER,
      senderGroupKey: record.self!, sentAt: CLOCK, roster: true,
      payload: decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({ members: record.members, admins: record.admins, name: record.name, sentAt: CLOCK })),
    };
    const admitRow = {
      address: '0:' + '11'.repeat(32), epoch: withSnapshot.snapshot!.epoch, generation: 0, seq: 2, kind: GROUP_KIND.ADMIT,
      senderGroupKey: record.self!, sentAt: CLOCK + 1, roster: true,
      payload: decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [otherMember], sentAt: CLOCK + 1 })),
    };
    const lane = {
      buckets: async () => [], read: async () => [],
      rosterBuckets: async () => [{ address: '0:' + '11'.repeat(32) }],
      readSnapshot: async (args: any) => { served.snapshotReads += 1; expect(hex(args.rosterKey)).toBe(hex(record.rosterKeys['0'])); expect(args.pointer.seq).toBe(1); return snapshotRow; },
      readRoster: async (args: any) => {
        if (args.adminPublicKeys.length === 1 && hex(args.adminPublicKeys[0]) === guestKey) { served.ownReads += 1; return []; }
        served.rosterReads += 1; expect(args.adminPublicKeys.map(hex)).toContain(hex(record.self!)); return [admitRow];
      },
      avatarTip: async () => 0, readAvatar: async () => null,
    };
    const guestSide = runtimeFor(guest, { lane });
    const adopted = await guestSide.runtime.adopt(parseGroupInviteToken(seeded.runtime.secretFor(id) && (await import('../web/group-protocol.mjs')).encodeGroupInviteToken(seeded.runtime.secretFor(id)))!);
    expect(adopted.snapshotApplied).toBe(false);
    expect(adopted.members.map((m: any) => hex(m.groupKey)), 'nothing yet but the inviter\'s bare seat').toEqual([hex(record.self!)]);
    expect(adopted.admins.map(hex), 'the inviter is the one admin known').toEqual([hex(record.self!)]);
    expect(adopted.rosterCursor, 'at the snapshot; the day before it is read while it is not applied (round 192: a newcomer whose pointer never landed could send nothing on its first day)').toBe(withSnapshot.snapshot!.epoch);

    const passes = await guestSide.runtime.sync();
    const seen = passes[0].record;
    expect(served.snapshotReads).toBe(1);
    expect(seen.snapshotApplied).toBe(true);
    expect(seen.members.map((m: any) => m.wallet).sort(), 'the founder from the snapshot, the other from the delta').toEqual([admin.wallet, other.wallet].sort());
    expect(seen.rosterCursor).toBe(Math.floor(CLOCK / 86_400));

    await guestSide.runtime.sync();
    expect(served.snapshotReads).toBe(1);
    expect(served.rosterReads).toBe(2);
    expect(served.ownReads, 'none').toBe(0);
  });

  it('GR-07: a sync pass turns the ratchet, reads nothing when nothing moved, and keeps the window', async () => {
    const failures: string[] = [];
    const readStates = vi.fn(async () => new Map());
    const readMessagesWithSource = vi.fn(async () => []);
    let clock = CLOCK;
    const { runtime } = runtimeFor(identityFor(0x71), {
      readStates, readMessagesWithSource, now: () => clock,
      onError: (where: string, e: any) => { failures.push(`${where}: ${e?.message ?? e}`); },
    });
    const record = await runtime.create({ name: 'the kitchen' });
    clock = CLOCK + 2 * 86_400;
    const passes = await runtime.sync();
    expect(failures, 'the pass reported no trouble').toEqual([]);
    expect(passes.length).toBe(1);
    expect(passes[0].record.epochs.length).toBe(3);
    expect(readStates, 'one batched accountStates for the whole group').toHaveBeenCalledTimes(1);
    expect(readMessagesWithSource).not.toHaveBeenCalled();
    expect(passes[0].messages).toEqual([]);
    const reloaded = await runtime.load();
    expect(reloaded[0].epochs.length).toBe(3);
    void record;
  });


  it('GR-10: the first claim of a lane-day reads the chain floor — a sibling device wrote 5, this one claims 6', async () => {
    const readLastSeq = vi.fn(async () => 5);
    const { runtime, sent } = runtimeFor(identityFor(0x91), { readLastSeq });
    const record = await runtime.create({ name: 'two phones' });
    const first = await runtime.say(hex(record.groupId), 'from the second phone');
    expect(readLastSeq, 'the lane floor is read once, before the first claim').toHaveBeenCalledTimes(1);
    expect(first.firstSeq, 'claimed above what the chain holds, not from the empty local counter').toBe(6);
    expect(first.lastSeq).toBe(6);
    expect(first.epoch).toBe(Math.floor(CLOCK / 86_400));
    expect(sent.length).toBe(1);
    const second = await runtime.say(hex(record.groupId), 'and again');
    expect(readLastSeq, 'a message reads the floor again').toHaveBeenCalledTimes(2);
    expect(second.firstSeq).toBe(7);
  });

  it('GR-10B: a floor read that fails refuses the send rather than claiming blind', async () => {
    const { runtime, sent } = runtimeFor(identityFor(0x92), { readLastSeq: async () => { throw new Error('429'); } });
    const record = await runtime.create({ name: 'offline' });
    await expect(runtime.say(hex(record.groupId), 'blind')).rejects.toThrow(/429/);
    expect(sent.length, 'nothing was signed').toBe(0);
  });

  it('GR-11: a pass that reads this device\'s own lane raises its counter — the next claim follows the chain', async () => {
    const identity = identityFor(0x93);
    const seeded = runtimeFor(identity);
    const record = await seeded.runtime.create({ name: 'own rows' });
    const selfKey = record.self!;
    const store = createMemoryGroupRecordStore();
    await store.put(hex(record.groupId), JSON.parse(JSON.stringify((await import('../web/group-store.mjs')).serializeGroupRecord(record))));
    const sent: any[] = [];
    const runtime = createGroupRuntime({
      store, identity, send: async (messages: any[]) => { sent.push(...messages); },
      vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
      publishValue: 19_100_000n, now: () => CLOCK, boundary: Math.floor(CLOCK / 86_400),
      random: (n: number) => new Uint8Array(n).fill(0x5C),
      lane: {
        buckets: async () => [{ address: '0:' + '22'.repeat(32), epoch: record.epochs[0].epoch, generation: 0, member: selfKey }],
        rosterBuckets: async () => [], readRoster: async () => [], readSnapshot: async () => null,
        read: async () => [{
          address: '0:' + '22'.repeat(32), epoch: record.epochs[0].epoch, generation: 0, seq: '3', kind: GROUP_KIND.TEXT,
          senderGroupKey: selfKey, sentAt: CLOCK, payload: { text: 'written by my other phone', sentAt: CLOCK },
        }],
      },
    });
    await runtime.load();
    const passes = await runtime.sync();
    expect(passes[0].messages.length).toBe(1);
    expect(passes[0].record.seenSeq['0:' + '22'.repeat(32)], 'the lane\'s highest seq read is remembered for paging').toBe(3);
    const said = await runtime.say(hex(record.groupId), 'mine, after theirs');
    expect(said.firstSeq, 'claimed above the sibling\'s row').toBe(4);
    expect(sent.length).toBe(1);
  });

  it('GR-12: a removal on a stale record waits for a pass, is published from TODAY, and the new key is born in the epoch it is written in', async () => {
    const admin = identityFor(0x94);
    const guest = identityFor(0x95);
    const dayZero = runtimeFor(admin);
    const record = await dayZero.runtime.create({ name: 'yesterday' });
    const guestKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: record.groupId }));
    await dayZero.runtime.admit(hex(record.groupId), [{
      groupKey: guestKey, wallet: guest.wallet, keyId: guest.keyId, name: guest.name,
      x25519PublicKey: guest.x25519PublicKey, mlKem768PublicKey: guest.mlKem768PublicKey,
    }]);
    const stored = createMemoryGroupRecordStore();
    await stored.put(hex(record.groupId), JSON.parse(JSON.stringify((await import('../web/group-store.mjs')).serializeGroupRecord({ ...dayZero.runtime.get(hex(record.groupId))!, pendingControl: [] }))));
    const tomorrow = CLOCK + 86_400;
    const later = createGroupRuntime({
      store: stored, identity: admin, send: async () => {},
      vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
      publishValue: 19_100_000n, now: () => tomorrow, boundary: Math.floor(CLOCK / 86_400),
      random: (n: number) => new Uint8Array(n).fill(0x5D),
      lane: { buckets: async () => [], rosterBuckets: async () => [], readRoster: async () => [], readSnapshot: async () => null, read: async () => [] },
    });
    await later.load();
    await expect(later.remove(hex(record.groupId), guestKey), 'not written from a record behind its roster').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await later.sync();
    const cut = await later.remove(hex(record.groupId), guestKey);
    const today = Math.floor(tomorrow / 86_400);
    const fresh = cut.epochs.find((e: any) => e.generation === 1);
    expect(fresh, 'the new generation was adopted').toBeTruthy();
    expect(fresh!.epoch, 'at today\'s epoch — the one the REMOVE was written in — not the stale record\'s day').toBe(today);
    expect(cut.epochs.some((e: any) => e.generation === 0 && e.epoch === today), 'the record was advanced to today before publishing').toBe(true);
    expect(cut.rosterCursor).toBe(today);
  });

  it('GR-13: a key that is not a curve point is refused at the token and at the admit, and never reaches the roster', async () => {
    const { runtime, sent } = runtimeFor(identityFor(0x96));
    const record = await runtime.create({ name: 'strict' });
    let junk = bytes(0xff);
    for (let fill = 0xff; fill > 0; fill -= 1) {
      junk = bytes(fill);
      try { (await import('../web/vendor/@noble/curves/ed25519.js')).ed25519.Point.fromBytes(junk); } catch { break; }
    }
    sent.length = 0;
    const noted = await runtime.noteCandidate(hex(record.groupId), { groupKey: junk, wallet: '0:' + '77'.repeat(32), keyId: 'k' });
    expect((noted!.candidates ?? []).length, 'not even listed as a candidate').toBe(0);
    const admitted = await runtime.admit(hex(record.groupId), [{ groupKey: junk, wallet: null, keyId: null, name: null, x25519PublicKey: null, mlKem768PublicKey: null }]);
    expect(admitted.members.length, 'the roster is unchanged').toBe(1);
    expect(sent.length, 'and nothing was published').toBe(0);
  });

  it('GR-14: the sender is told the door and whether the vault must be created first', async () => {
    const routes: any[] = [];
    const flight = { wallet: 'W', settled: false };
    const vaultRouting = async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n, deployVault: true, deployFlight: flight });
    const { runtime } = runtimeFor(identityFor(0x97), { vaultRouting, send: async (_m: any[], route: any) => { routes.push(route); } });
    const record = await runtime.create({ name: 'first message ever' });
    await runtime.say(hex(record.groupId), 'hello');
    expect(routes.length).toBe(1);
    expect(routes[0]).toEqual({ door: 'vault', vaultAddress: `0:${'aa'.repeat(32)}`, deployVault: true, deployFlight: flight });
    expect(routes[0].deployFlight, 'the very flight, not a copy').toBe(flight);
    const direct = runtimeFor(identityFor(0x98), { boundary: Math.floor(CLOCK / 86_400) + 10, send: async (_m: any[], route: any) => { routes.push(route); } });
    const before = await direct.runtime.create({ name: 'before the flip' });
    await direct.runtime.say(hex(before.groupId), 'hello');
    expect(routes[1].door).toBe('direct');
    expect(routes[1].deployVault).toBe(false);
  });


  it('GR-16: the roster cursor holds over a failed roster-lane read, and moves on a clean one', async () => {
    const admin = identityFor(0xa1);
    const member = identityFor(0xa2);
    const seeded = runtimeFor(admin);
    const record = await seeded.runtime.create({ name: 'cursor' });
    const adminKey = record.self!;
    const memberKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: member.vaultSeed, groupId: record.groupId }));
    const store = createMemoryGroupRecordStore();
    const dayZero = record.epochs[0].epoch;
    await store.put(hex(record.groupId), JSON.parse(JSON.stringify((await import('../web/group-store.mjs')).serializeGroupRecord({
      ...record, self: memberKey, admins: [adminKey], rosterCursor: dayZero,
      members: [{ groupKey: memberKey, wallet: member.wallet, keyId: member.keyId, name: member.name, x25519PublicKey: member.x25519PublicKey, mlKem768PublicKey: member.mlKem768PublicKey }],
    }))));
    let rosterFails = true;
    const rosterLane = `0:${'a3'.repeat(32)}`;
    const runtime = createGroupRuntime({
      store, identity: member, send: async () => {},
      vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
      publishValue: 19_100_000n, now: () => CLOCK + 2 * 86_400, boundary: Math.floor(CLOCK / 86_400),
      lane: {
        buckets: async () => [], readSnapshot: async () => null, read: async () => [],
        rosterBuckets: async ({ epochs }: any) => epochs.map((epoch: number) => ({ address: rosterLane, epoch, generation: 0, member: adminKey, roster: true })),
        readRoster: async ({ onShardFailed }: any) => { if (rosterFails) onShardFailed(rosterLane, new Error('429')); return []; },
      },
    });
    await runtime.load();
    const failed = await runtime.sync();
    expect(failed[0].record.rosterCursor, 'a declined read of an admin lane leaves the cursor where it was').toBe(dayZero);
    rosterFails = false;
    const clean = await runtime.sync();
    expect(clean[0].record.rosterCursor, 'a clean read moves it to today').toBe(Math.floor((CLOCK + 2 * 86_400) / 86_400));
  });

  it('GR-17: a leaving admin leaves the admin set; the last admin cannot be removed; the sole admin cannot leave a room with people in it', async () => {
    const admin = identityFor(0xa4);
    const guest = identityFor(0xa5);
    const { runtime } = runtimeFor(admin);
    const record = await runtime.create({ name: 'admins' });
    const guestKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: record.groupId }));
    await runtime.admit(hex(record.groupId), [{ groupKey: guestKey, wallet: guest.wallet, keyId: guest.keyId, name: guest.name, x25519PublicKey: guest.x25519PublicKey, mlKem768PublicKey: guest.mlKem768PublicKey }]);
    await expect(runtime.remove(hex(record.groupId), record.self!, { cutReading: false })).rejects.toThrow(/owner cannot be removed/);
    await expect(runtime.leave(hex(record.groupId))).rejects.toThrow(/only admin cannot leave/);
    {
      const { applyGroupRows: fold, serializeGroupRecord: ser, parseGroupRecord: par } = await import('../web/group-store.mjs');
      void fold;
      const legacy = par({ ...ser(runtime.get(hex(record.groupId))), owner: null });
      expect(legacy.owner).toBeNull();
    }
    await expect(runtime.setAdmins(hex(record.groupId), [])).rejects.toThrow(/at least one admin/);
    await expect(runtime.setAdmins(hex(record.groupId), [bytes(0x77)])).rejects.toThrow(/must be a member/);
    const { applyGroupRows } = await import('../web/group-store.mjs');
    const two = await runtime.setAdmins(hex(record.groupId), [record.self!, guestKey]);
    const folded = applyGroupRows(two, [{ epoch: two.epochs[0].epoch, generation: 0, seq: '1', kind: GROUP_KIND.LEAVE, senderGroupKey: guestKey, sentAt: CLOCK, roster: true, payload: { groupKey: guestKey, sentAt: CLOCK } }]);
    expect(folded.record.members.some((m: any) => hex(m.groupKey) === hex(guestKey))).toBe(false);
    expect(folded.record.admins.some((a: any) => hex(a) === hex(guestKey)), 'gone from the admin set too').toBe(false);
  });

  it('GR-18: malformed KeyShard keys are refused at the token and the admit, and a rekey skips a member it cannot wrap to', async () => {
    const admin = identityFor(0xa6);
    const good = identityFor(0xa7);
    const { runtime, sent } = runtimeFor(admin);
    const record = await runtime.create({ name: 'keys' });
    const goodKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: good.vaultSeed, groupId: record.groupId }));
    const badKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: bytes(0xa8), groupId: record.groupId }));
    const junkKem = new Uint8Array(1184).fill(0xff);
    sent.length = 0;
    const refused = await runtime.admit(hex(record.groupId), [{ groupKey: badKey, wallet: null, keyId: null, name: null, x25519PublicKey: good.x25519PublicKey, mlKem768PublicKey: junkKem }]);
    expect(refused.members.length, 'not admitted').toBe(1);
    expect(sent.length).toBe(0);
    const noted = await runtime.noteCandidate(hex(record.groupId), { groupKey: badKey, wallet: '0:' + '99'.repeat(32), keyId: 'k', x25519PublicKey: good.x25519PublicKey, mlKem768PublicKey: junkKem });
    expect((noted!.candidates ?? []).length, 'not even a candidate').toBe(0);
    const keyless = await runtime.admit(hex(record.groupId), [{ groupKey: goodKey, wallet: good.wallet, keyId: good.keyId, name: good.name, x25519PublicKey: null, mlKem768PublicKey: null }]);
    expect(keyless.members.length).toBe(1);
    expect(sent.length, 'nothing paid').toBe(0);
    await runtime.admit(hex(record.groupId), [{ groupKey: goodKey, wallet: good.wallet, keyId: good.keyId, name: good.name, x25519PublicKey: good.x25519PublicKey, mlKem768PublicKey: good.mlKem768PublicKey }]);
    const skipped: any[] = [];
    const envelope = await sealGroupRekeyEnvelope({
      groupId: record.groupId, generation: 1, newKey: bytes(0x7e),
      members: [
        { groupKey: goodKey, x25519PublicKey: good.x25519PublicKey, mlKem768PublicKey: good.mlKem768PublicKey },
        { groupKey: badKey, x25519PublicKey: good.x25519PublicKey, mlKem768PublicKey: junkKem },
      ],
      onSkipped: (member: any) => skipped.push(hex(member.groupKey)),
    });
    expect(skipped).toEqual([hex(badKey)]);
    expect(envelope.length).toBeGreaterThan(0);
  });

  it('GR-19: two sends racing on one group claim distinct seqs, and a pass reports whether the own lane was read', async () => {
    const { runtime } = runtimeFor(identityFor(0xa9));
    const record = await runtime.create({ name: 'race' });
    const [a, b] = await Promise.all([runtime.say(hex(record.groupId), 'one'), runtime.say(hex(record.groupId), 'two')]);
    expect(new Set([a.firstSeq, b.firstSeq]).size, 'serialised under the group lock').toBe(2);
    expect(Math.max(a.firstSeq, b.firstSeq)).toBe(2);
    const own = identityFor(0xaa);
    const seeded = runtimeFor(own);
    const mine = await seeded.runtime.create({ name: 'own lane' });
    const store = createMemoryGroupRecordStore();
    await store.put(hex(mine.groupId), JSON.parse(JSON.stringify((await import('../web/group-store.mjs')).serializeGroupRecord(mine))));
    const ownLane = `0:${'ab'.repeat(32)}`;
    const failing = createGroupRuntime({
      store, identity: own, send: async () => {},
      vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
      publishValue: 19_100_000n, now: () => CLOCK, boundary: Math.floor(CLOCK / 86_400),
      lane: {
        buckets: async ({ epochs }: any) => epochs.map((e: any) => ({ address: ownLane, epoch: e.epoch, generation: e.generation, member: mine.self })),
        rosterBuckets: async () => [], readRoster: async () => [], readSnapshot: async () => null,
        read: async ({ onShardFailed }: any) => { onShardFailed(ownLane, new Error('429')); return []; },
      },
    });
    await failing.load();
    const passes = await failing.sync();
    expect(passes[0].ownLaneRead).toBe(false);
  });


  it('GR-20: a hostile invite plants no dead record — every field it names must be well-formed', async () => {
    const { runtime } = runtimeFor(identityFor(0xb1));
    const good = { groupId: 'ab'.repeat(32), key: 'cd'.repeat(32), epoch: Math.floor(CLOCK / 86_400), generation: 0, name: 'x', inviter: null, rosterKey: null, snapshot: null };
    await expect(runtime.adopt({ ...good, generation: 'NaN' })).rejects.toThrow(/generation/);
    await expect(runtime.adopt({ ...good, key: 'cd'.repeat(16) })).rejects.toThrow(/day key/);
    await expect(runtime.adopt({ ...good, rosterKey: 'ef'.repeat(8) })).rejects.toThrow(/roster key/);
    await expect(runtime.adopt({ ...good, inviter: 'ff'.repeat(32) })).rejects.toThrow(/inviter/);
    await expect(runtime.adopt({ ...good, snapshot: { epoch: good.epoch, generation: 0, admin: 'ff'.repeat(32), seq: 1, parts: 1 } })).rejects.toThrow(/snapshot/);
    expect(runtime.list().length, 'nothing was persisted').toBe(0);
    const record = await runtime.adopt(good);
    expect(hex(record.groupId)).toBe('ab'.repeat(32));
  });

  it('GR-21: a join whose auto-admit could not be sent stays a candidate the admin can admit with one press', async () => {
    const admin = identityFor(0xb2);
    const guest = identityFor(0xb3);
    let fail = true;
    const { runtime } = runtimeFor(admin, { send: async () => { if (fail) throw new Error('no GRAM'); } });
    const record = await runtime.create({ name: 'kept' });
    await runtime.noteInvite(hex(record.groupId), { wallet: guest.wallet, keyId: guest.keyId, name: guest.name });
    const candidate = await signedAsk(guest, record.groupId);
    const guestKey = candidate.groupKey;
    const after = await runtime.noteCandidate(hex(record.groupId), candidate);
    expect(after!.members.length, 'not admitted — the send failed').toBe(1);
    expect(after!.candidates.some((c: any) => hex(c.groupKey) === hex(guestKey)), 'but kept as a candidate').toBe(true);
    fail = false;
    const admitted = await runtime.admit(hex(record.groupId), [candidate]);
    expect(admitted.members.length).toBe(2);
    expect(admitted.pendingControl.length, 'the admit waits for its own row to be read back').toBe(1);
    expect(admitted.pendingControl[0].kind).toBe(GROUP_KIND.ADMIT);
  });

  it('GR-22: after a rekey the pass reads the generation just left for two days, and a competing earlier rekey wins — the lost one is published again', async () => {
    const admin = identityFor(0xb4);
    const other = identityFor(0xb5);
    const victim = identityFor(0xb6);
    const requested: any[] = [];
    const rosterRows: any[] = [];
    const { runtime, store, sent } = runtimeFor(admin, {
      lane: {
        buckets: async () => [], readSnapshot: async () => null, read: async () => [],
        rosterBuckets: async ({ generation, epochs, adminPublicKeys }: any) => {
          requested.push({ generation, epochs: [...epochs] });
          return epochs.flatMap((epoch: number) => adminPublicKeys.map((a: Uint8Array) => ({ address: `0:${hex(a).slice(0, 2).repeat(32)}`, epoch, generation, member: a, roster: true })));
        },
        readRoster: async ({ generation }: any) => rosterRows.filter((r) => r.generation === generation),
      },
    });
    const record = await runtime.create({ name: 'race' });
    const id = hex(record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    const victimKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: victim.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [
      { groupKey: otherKey, wallet: other.wallet, keyId: other.keyId, name: other.name, x25519PublicKey: other.x25519PublicKey, mlKem768PublicKey: other.mlKem768PublicKey },
      { groupKey: victimKey, wallet: victim.wallet, keyId: victim.keyId, name: victim.name, x25519PublicKey: victim.x25519PublicKey, mlKem768PublicKey: victim.mlKem768PublicKey },
    ]);
    await runtime.setAdmins(id, [record.self!, otherKey]);
    await ownRowsShown({ runtime, store }, id);
    const removed = await runtime.remove(id, victimKey, { cutReading: true });
    expect(removed.epochs.some((e: any) => e.generation === 1 && e.speculative === true)).toBe(true);
    const sentBefore = sent.length;
    requested.length = 0;
    await runtime.sync();
    expect(requested.some((r) => r.generation === 1)).toBe(true);
    expect(requested.some((r) => r.generation === 0), 'the generation just left is still read').toBe(true);
    const epoch = Math.floor(CLOCK / 86_400);
    rosterRows.push({
      address: `0:${hex(otherKey).slice(0, 2).repeat(32)}`, epoch, generation: 0, seq: 1, kind: GROUP_KIND.REMOVE, roster: true,
      senderGroupKey: otherKey, sentAt: CLOCK - 100, createdAt: CLOCK - 100,
      payload: { groupKey: bytes(0x99), generation: 1, envelope: new Uint8Array([1, 2, 3]), sentAt: CLOCK - 100 },
    });
    const passes = await runtime.sync();
    const after = passes[0].record;
    expect(after.pendingControl.some((e: any) => e.kind === GROUP_KIND.REMOVE), 'the own REMOVE still waits for its row').toBe(true);
    expect(sent.length, 'nothing more was sent for a rekey that could not be opened').toBe(sentBefore);
  });

  it('GR-15: an invite from further back than the ratchet can walk is refused rather than derived for hours', async () => {
    const { runtime } = runtimeFor(identityFor(0x99));
    const record = await runtime.create({ name: 'old' });
    const secret = runtime.secretFor(hex(record.groupId));
    await expect(runtime.adopt({ ...secret, groupId: 'ab'.repeat(32), epoch: Math.floor(CLOCK / 86_400) - 20_000 }))
      .rejects.toThrow(/out of the ratchet's reach/);
  });

  it('GR-QUEUE-01: the people waiting at the door cost the room nothing', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0x21);
    const { runtime } = runtimeFor(owner, { store: recordStore, requests });
    const record = await runtime.create({ name: 'the door' });
    const id = hex(record.groupId);
    const sizeOfRoom = async () => JSON.stringify(await recordStore.get(id)).length;
    const empty = await sizeOfRoom();

    const asker = (n: number) => {
      const seed = new Uint8Array(32); seed[0] = n & 0xff; seed[1] = (n >> 8) & 0xff;
      const kem = ml_kem768.keygen(new Uint8Array(64).fill((n % 200) + 1));
      const xSecret = bytes((n % 200) + 3);
      const wallet = `0:${String(n).padStart(64, '0')}`;
      const x25519PublicKey = x25519.getPublicKey(xSecret);
      return {
        groupKey: groupMemberPublicKey(seed), wallet, keyId: `k-${n}`, name: `asker-${n}`, x25519PublicKey, mlKem768PublicKey: kem.publicKey,
        signature: signGroupJoin({ memberSeed: seed, groupId: record.groupId, wallet, x25519PublicKey, mlKem768PublicKey: kem.publicKey }),
      };
    };

    const waiting = [asker(1), asker(2), asker(3)];
    for (const one of waiting) await runtime.noteCandidate(id, one);
    expect(runtime.get(id).candidates.map((c: any) => c.name), 'the screen sees them').toEqual(['asker-1', 'asker-2', 'asker-3']);
    expect(await requests.list(id), 'and so does the queue').toHaveLength(3);
    expect(await sizeOfRoom(), 'and the room is the size it was').toBe(empty);
    expect(JSON.stringify(await recordStore.get(id)), 'not one of them is in the room blob').not.toContain('asker-1');

    const { runtime: reopened } = runtimeFor(owner, { store: recordStore, requests });
    await reopened.load();
    expect(reopened.get(id).candidates.map((c: any) => c.name)).toEqual(['asker-1', 'asker-2', 'asker-3']);

    await reopened.admit(id, [waiting[1]]);
    expect((await requests.list(id)).map((c: any) => c.name)).toEqual(['asker-1', 'asker-3']);
    expect(reopened.get(id).members.some((m: any) => hex(m.groupKey) === hex(waiting[1].groupKey))).toBe(true);
  });

  it('GR-QUEUE-02: a room written before the queue moved out gives its waiting people up on the first load', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0x22);
    const first = runtimeFor(owner, { store: recordStore });
    const record = await first.runtime.create({ name: 'the old room' });
    const id = hex(record.groupId);
    const seed = new Uint8Array(32); seed[0] = 9;
    const kem = ml_kem768.keygen(new Uint8Array(64).fill(9));
    const xSecret = bytes(11);
    const old = {
      groupKey: groupMemberPublicKey(seed), wallet: `0:${'9'.repeat(64)}`, keyId: 'k-old', name: 'from-the-old-record',
      x25519PublicKey: x25519.getPublicKey(xSecret), mlKem768PublicKey: kem.publicKey,
    };
    const blob: any = await recordStore.get(id);
    const unsignedSeed = new Uint8Array(32); unsignedSeed[0] = 10;
    blob.candidates = [{
      groupKey: hex(old.groupKey), wallet: old.wallet, keyId: old.keyId, name: old.name,
      x: hex(old.x25519PublicKey), k: hex(old.mlKem768PublicKey), at: 1_790_000_000, sg: 1,
    }, {
      groupKey: hex(groupMemberPublicKey(unsignedSeed)), wallet: `0:${'a'.repeat(64)}`, keyId: 'k-unsigned', name: 'unsigned-in-the-old-record',
      x: hex(old.x25519PublicKey), k: hex(old.mlKem768PublicKey), at: 1_790_000_000,
    }];
    await recordStore.put(id, blob);
    expect(JSON.stringify(await recordStore.get(id)), 'the old shape really is in the blob').toContain('from-the-old-record');

    const { runtime: migrated } = runtimeFor(owner, { store: recordStore, requests });
    await migrated.load();
    expect((await requests.list(id)).map((c: any) => c.name), 'lifted into the queue').toEqual(['from-the-old-record']);
    expect(migrated.get(id).candidates, 'and still on screen').toHaveLength(1);
    expect(JSON.stringify(await recordStore.get(id)), 'and gone from the room blob').not.toContain('from-the-old-record');
    expect(JSON.stringify(await recordStore.get(id)), 'the unsigned one too').not.toContain('unsigned-in-the-old-record');
  });

  it('GR-RENAME-01: an admin renames the room, and the row says only what changed', async () => {
    const owner = identityFor(0x31);
    const { runtime, sent } = runtimeFor(owner);
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    const before = sent.length;

    const renamed = await runtime.setName(id, 'the yard');
    expect(renamed.name, 'the record wears the new name').toBe('the yard');
    expect(runtime.get(id).name).toBe('the yard');
    expect(sent.length, 'one row on the wire, not a roster and not a picture').toBe(before + 1);

    const again = sent.length;
    await runtime.setName(id, 'the yard');
    expect(sent.length).toBe(again);

    await expect(runtime.setName(id, '   ')).rejects.toThrow(/needs a name/);
    const stranger = identityFor(0x32);
    const theirs = runtimeFor(stranger);
    await theirs.runtime.adopt({
      groupId: id, key: hex(record.epochs[0].key), epoch: record.epochs[0].epoch, generation: 0,
      name: 'the yard', inviter: hex(record.self!), rosterKey: null, snapshot: null, root: record.root,
    } as any);
    await expect(theirs.runtime.setName(id, 'mine now')).rejects.toThrow(/only an admin/);
  });

  it('GR-FEE-01: the owner prices the door — one PROFILE row, believed at once; saying what stands costs nothing; nobody else may', async () => {
    const owner = identityFor(0x41);
    const { runtime, sent } = runtimeFor(owner);
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    const before = sent.length;
    const priced = await runtime.setEntryFee(id, '5000000000');
    expect(priced.entryFee).toBe('5000000000');
    expect(runtime.get(id).entryFee).toBe('5000000000');
    expect(sent.length, 'one row on the wire').toBe(before + 1);
    expect(priced.pendingControl.at(-1)).toMatchObject({ kind: GROUP_KIND.PROFILE, revert: { entryFee: null } });
    expect(runtime.controlPlan(id, GROUP_KIND.PROFILE, { entryFee: '5000000000' }).count).toBe(1);
    const pricedSnapshot = runtime.snapshotPlan(id)!.parts[0].chunkBytes;
    await runtime.setEntryFee(id, 5000000000n);
    expect(sent.length, 'the same price is not published').toBe(before + 1);
    await expect(runtime.setEntryFee(id, '-1')).rejects.toThrow(/positive/);
    await expect(runtime.setEntryFee(id, '1.5')).rejects.toThrow(/positive/);
    const cleared = await runtime.setEntryFee(id, null);
    expect(cleared.entryFee).toBeNull();
    expect(pricedSnapshot - runtime.snapshotPlan(id)!.parts[0].chunkBytes, 'the snapshot payload said the price').toBe(8);
    expect(sent.length).toBe(before + 2);
    expect(cleared.pendingControl.at(-1)).toMatchObject({ kind: GROUP_KIND.PROFILE, revert: { entryFee: '5000000000' } });
    expect((await runtime.setEntryFee(id, '0')).entryFee, 'zero is free, and free is what stands').toBeNull();
    expect(sent.length).toBe(before + 2);
    const stranger = identityFor(0x46);
    const theirs = runtimeFor(stranger);
    await theirs.runtime.adopt({
      groupId: id, key: hex(record.epochs[0].key), epoch: record.epochs[0].epoch, generation: 0,
      name: 'the kitchen', inviter: hex(record.self!), rosterKey: null, snapshot: null, root: record.root,
    } as any);
    await expect(theirs.runtime.setEntryFee(id, '5')).rejects.toThrow(/owner/);
    const nameless = runtimeFor({ ...identityFor(0x49), wallet: null });
    const unpayable = await nameless.runtime.create({ name: 'nowhere to pay' });
    await expect(nameless.runtime.setEntryFee(hex(unpayable.groupId), '5')).rejects.toThrow(/wallet/);
    expect((await nameless.runtime.setEntryFee(hex(unpayable.groupId), null)).entryFee, 'a free room needs nothing').toBeNull();
  });

  it('GR-DECLINE-01: an admin declines a request — off the list, not brought back by the rescan, kept across a relaunch, nothing on chain; Admit still works', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0x23);
    const { runtime, sent } = runtimeFor(owner, { store: recordStore, requests });
    const record = await runtime.create({ name: 'the door' });
    const id = hex(record.groupId);
    const secret = runtime.secretFor(id);
    const tokenOf = async (who: any) => { const side = runtimeFor(who); await side.runtime.adopt(secret); return parseGroupJoinToken(side.runtime.joinTokenFor(id))!; };
    const a = await tokenOf(identityFor(0x31));
    const b = await tokenOf(identityFor(0x32));
    await runtime.noteCandidate(id, a);
    await runtime.noteCandidate(id, b);
    sent.length = 0;
    const declined = await runtime.declineCandidate(id, a.groupKey);
    expect(sent.length, 'nothing is written to the chain').toBe(0);
    expect(groupCandidatesWaiting(declined).map((c: any) => hex(c.groupKey))).toEqual([hex(b.groupKey)]);
    expect((await requests.list(id)).find((row: any) => row.groupKey === hex(a.groupKey)), 'the mark rides the queue row').toMatchObject({ d: 1 });
    expect(groupCandidatesWaiting(await runtime.noteCandidate(id, a)).map((c: any) => hex(c.groupKey))).toEqual([hex(b.groupKey)]);
    const { runtime: reopened } = runtimeFor(owner, { store: recordStore, requests });
    await reopened.load();
    expect(groupCandidatesWaiting(reopened.get(id)).map((c: any) => hex(c.groupKey))).toEqual([hex(b.groupKey)]);
    const declinedOnce = reopened.get(id);
    expect(await reopened.declineCandidate(id, a.groupKey), 'twice changes nothing').toBe(declinedOnce);
    const held = reopened.get(id).candidates.find((c: any) => hex(c.groupKey) === hex(a.groupKey));
    const seated = await reopened.admit(id, [held]);
    expect(seated.members.some((m: any) => hex(m.groupKey) === hex(a.groupKey))).toBe(true);
    expect((await requests.list(id)).map((row: any) => row.groupKey)).toEqual([hex(b.groupKey)]);
  });

  it('GR-DECLINE-02: a decline decides nothing else — an invitation still admits, Admit is still there, a payment lets nobody in by itself, and only an admin declines', async () => {
    const admin = identityFor(0x46);
    let answer: any = { paid: false };
    const { runtime } = runtimeFor(admin, { readEntryPayment: async () => answer });
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    await runtime.setEntryFee(id, '2000000000');
    const secret = runtime.secretFor(id);
    const sides: any[] = [];
    const tokenOf = async (who: any) => { const side = runtimeFor(who); sides.push(side); await side.runtime.adopt(secret); return parseGroupJoinToken(side.runtime.joinTokenFor(id))!; };
    const payer = identityFor(0x47);
    const payerToken = await tokenOf(payer);
    await runtime.noteCandidate(id, payerToken);
    await runtime.declineCandidate(id, payerToken.groupKey);
    expect(groupCandidatesWaiting(runtime.get(id))).toHaveLength(0);
    answer = { paid: true, at: CLOCK };
    const after = await runtime.noteCandidate(id, payerToken);
    expect(after.members.map((m: any) => m.wallet)).not.toContain(payer.wallet);
    expect(groupCandidatesWaiting(after)).toHaveLength(0);
    const held = after.candidates.find((c: any) => hex(c.groupKey) === hex(payerToken.groupKey));
    expect((await runtime.admit(id, [held])).members.map((m: any) => m.wallet)).toContain(payer.wallet);
    await runtime.setEntryFee(id, null);
    const guest = identityFor(0x48);
    const guestToken = await tokenOf(guest);
    await runtime.noteCandidate(id, guestToken);
    await runtime.declineCandidate(id, guestToken.groupKey);
    await runtime.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name });
    expect((await runtime.noteCandidate(id, guestToken)).members.map((m: any) => m.wallet)).toContain(guest.wallet);
    await expect(sides[0].runtime.declineCandidate(id, guestToken.groupKey)).rejects.toThrow(/admin/);
  });

  it('GR-FEE-02: at a priced door the chain is asked whether a stranger paid and the row says so — a press lets them in, a guest is never asked, and a removed member pays again', async () => {
    const admin = identityFor(0x42);
    const stranger = identityFor(0x43);
    const invited = identityFor(0x44);
    const asked: any[] = [];
    let answer: any = { paid: false };
    let clock = CLOCK;
    const device = runtimeFor(admin, {
      now: () => clock,
      readEntryPayment: async (args: any) => { asked.push(args); if (answer instanceof Error) throw answer; return answer; },
    });
    const { runtime, sent } = device;
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    await runtime.setEntryFee(id, '2000000000');
    const secret = runtime.secretFor(id);
    const tokenOf = async (who: any) => { const side = runtimeFor(who); await side.runtime.adopt(secret); return parseGroupJoinToken(side.runtime.joinTokenFor(id))!; };
    const strangerToken = await tokenOf(stranger);
    sent.length = 0;
    const waiting = await runtime.noteCandidate(id, strangerToken);
    expect(sent.length).toBe(0);
    expect(waiting.candidates.map((c: any) => [c.wallet, c.paid])).toEqual([[stranger.wallet, false]]);
    expect(asked.at(-1)).toMatchObject({ wallet: stranger.wallet, ownerWallet: admin.wallet, entryFee: '2000000000', since: 0 });
    expect(hex(asked.at(-1).groupId)).toBe(id);
    expect(hex(asked.at(-1).groupKey)).toBe(hex(strangerToken.groupKey));
    const askedOnce = asked.length;
    await runtime.noteCandidate(id, strangerToken);
    expect(asked.length).toBe(askedOnce);
    clock += 60;
    answer = new Error('429');
    expect((await runtime.noteCandidate(id, strangerToken)).candidates[0].paid).toBe(false);
    expect(asked.length).toBe(askedOnce + 1);
    expect(sent.length).toBe(0);
    clock += 120;
    answer = { paid: true, at: clock };
    const listed = await runtime.noteCandidate(id, strangerToken);
    expect(sent.length, 'nothing published').toBe(0);
    expect(listed.members.map((m: any) => m.wallet)).not.toContain(stranger.wallet);
    expect(listed.candidates.map((c: any) => [c.wallet, c.paid])).toEqual([[stranger.wallet, true]]);
    const askedPaid = asked.length;
    clock += 600;
    await runtime.noteCandidate(id, strangerToken);
    expect(asked.length).toBe(askedPaid);
    answer = { paid: false };
    expect(await runtime.checkEntryPayment(id, strangerToken.groupKey), 'the chain asked at the press').toBe(false);
    expect(asked.length).toBe(askedPaid + 1);
    expect(runtime.get(id).candidates[0].paid, 'its answer stands, over a "paid" too (round 217)').toBe(false);
    answer = { paid: true, at: clock };
    expect(await runtime.checkEntryPayment(id, strangerToken.groupKey)).toBe(true);
    const seated = await runtime.admit(id, [runtime.get(id).candidates[0]]);
    expect(sent.length, 'one roster payload').toBe(1);
    expect(seated.members.map((m: any) => m.wallet)).toContain(stranger.wallet);
    expect(seated.candidates.length).toBe(0);
    const askedSeated = asked.length;
    const seatedNow = runtime.get(id);
    expect(await runtime.noteCandidate(id, strangerToken)).toBe(seatedNow);
    expect(asked.length, 'no chain read for a member').toBe(askedSeated);
    const askedBefore = asked.length;
    await runtime.noteInvite(id, { wallet: invited.wallet, keyId: invited.keyId, name: invited.name });
    const guest = await runtime.noteCandidate(id, await tokenOf(invited));
    expect(guest.members.map((m: any) => m.wallet)).toContain(invited.wallet);
    expect(asked.length, 'no payment asked of a guest').toBe(askedBefore);
    await ownRowsShown(device, id);
    const removed = await runtime.remove(id, strangerToken.groupKey);
    expect(removed.removals[hex(strangerToken.groupKey)]).toBe(clock);
    expect(removed.pendingControl.find((e: any) => e.kind === GROUP_KIND.REMOVE).revert.removals).toEqual({});
    answer = { paid: false };
    const again = await runtime.noteCandidate(id, strangerToken);
    expect(asked.at(-1).since).toBe(clock);
    expect(again.candidates.map((c: any) => c.wallet)).toEqual([stranger.wallet]);
    await chainShows(device, id);
    await runtime.setEntryFee(id, null);
    const askedFree = asked.length;
    const other = identityFor(0x45);
    const free = await runtime.noteCandidate(id, await tokenOf(other));
    expect(free.candidates.find((c: any) => c.wallet === other.wallet)?.paid).toBeNull();
    expect(asked.length).toBe(askedFree);
    const blind = runtimeFor(identityFor(0x47));
    const room = await blind.runtime.create({ name: 'blind' });
    await blind.runtime.setEntryFee(hex(room.groupId), '1000');
    const side = runtimeFor(identityFor(0x48)); await side.runtime.adopt(blind.runtime.secretFor(hex(room.groupId)));
    const unseen = await blind.runtime.noteCandidate(hex(room.groupId), parseGroupJoinToken(side.runtime.joinTokenFor(hex(room.groupId)))!);
    expect(unseen.candidates.length).toBe(1);
    expect(unseen.candidates[0].paid).toBeNull();
  });

  it('GR-R4-01: every publisher runs under the group lock — a handover and an admit at once claim two seqs, and the handover survives', async () => {
    const owner = identityFor(0x51);
    const guest = identityFor(0x52);
    const other = identityFor(0x53);
    const { runtime } = runtimeFor(owner);
    const record = await runtime.create({ name: 'handover' });
    const id = hex(record.groupId);
    const memberOf = async (who: any) => ({ groupKey: groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId })), wallet: who.wallet, keyId: who.keyId, name: who.name, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey });
    const guestMember = await memberOf(guest);
    await runtime.admit(id, [guestMember]);
    const [handover, admitted] = await Promise.all([runtime.transferOwnership(id, guestMember.groupKey), runtime.admit(id, [await memberOf(other)])]);
    const seqs = runtime.get(id).pendingControl.map((e: any) => `${e.kind}@${e.seq}`);
    expect(new Set(runtime.get(id).pendingControl.map((e: any) => e.seq)).size, `distinct seqs: ${seqs.join(' ')}`).toBe(runtime.get(id).pendingControl.length);
    expect(hex(runtime.get(id).owner!), 'the handover is not erased by the admit').toBe(hex(guestMember.groupKey));
    expect(runtime.get(id).members.length).toBe(3);
    void handover; void admitted;
    const { runtime: theirs } = runtimeFor(owner);
    const room = await theirs.create({ name: 'mine' });
    await theirs.admit(hex(room.groupId), [await memberOf(guest)]);
    await expect(theirs.leave(hex(room.groupId))).rejects.toThrow(/cannot leave|hands the group on/);
    await expect(theirs.remove(hex(room.groupId), room.self!, { cutReading: false })).rejects.toThrow(/owner cannot be removed/);
  });

  it('GR-R4-02: an ambiguous broadcast is a send — the seq is consumed and the write believed; a plain failure still fails', async () => {
    const owner = identityFor(0x54);
    let mode: 'ok' | 'ambiguous' | 'dead' = 'ok';
    const { runtime } = runtimeFor(owner, {
      send: async () => {
        if (mode === 'ambiguous') { const error: any = new Error('sendBoc timed out'); error.builtBoc = 'te6cc'; throw error; }
        if (mode === 'dead') throw new Error('no GRAM');
      },
    });
    const record = await runtime.create({ name: 'unsure' });
    const id = hex(record.groupId);
    const first = await runtime.say(id, 'one');
    mode = 'ambiguous';
    const second = await runtime.say(id, 'two');
    expect(second.firstSeq, 'the seq after an ambiguous send is consumed').toBe(first.lastSeq + 1);
    const renamed = await runtime.setName(id, 'believed');
    expect(renamed.name).toBe('believed');
    expect(renamed.pendingControl.at(-1)).toMatchObject({ kind: GROUP_KIND.PROFILE });
    mode = 'ok';
    const third = await runtime.say(id, 'three');
    expect(third.firstSeq, 'and the next claim is above it').toBe(second.lastSeq + 1);
    mode = 'dead';
    await expect(runtime.say(id, 'four')).rejects.toThrow(/no GRAM/);
  });

  it('GR-R4-03: a lift learned from the chain re-reads the lanes on this device — the paging marks and the lane marks of the lanes it concerns are dropped [round 13 — perf-6: those lanes only]', async () => {
    const owner = identityFor(0x56);
    const seeded = runtimeFor(owner);
    const made = await seeded.runtime.create({ name: 'lifted' });
    const guest = identityFor(0x57);
    const guestKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: made.groupId }));
    await seeded.runtime.admit(hex(made.groupId), [{ groupKey: guestKey, wallet: guest.wallet, keyId: guest.keyId, name: guest.name, x25519PublicKey: guest.x25519PublicKey, mlKem768PublicKey: guest.mlKem768PublicKey }]);
    const held = { ...seeded.runtime.get(hex(made.groupId))!, muted: [guestKey], seenSeq: { ['0:' + '22'.repeat(32)]: 9 } };
    const store = createMemoryGroupRecordStore();
    await store.put(hex(made.groupId), JSON.parse(JSON.stringify((await import('../web/group-store.mjs')).serializeGroupRecord(held))));
    const forgotten: string[] = [];
    const lift = { address: '0:' + '33'.repeat(32), epoch: made.epochs[0].epoch, generation: 0, seq: '2', roster: true, kind: GROUP_KIND.MUTE, senderGroupKey: made.self, payload: { groupKey: guestKey, lift: true, sentAt: CLOCK } };
    const runtime = createGroupRuntime({
      store, identity: owner, send: async () => {},
      vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
      publishValue: 19_100_000n, now: () => CLOCK, boundary: Math.floor(CLOCK / 86_400),
      lane: {
        buckets: async () => [{ address: '0:' + '22'.repeat(32), epoch: made.epochs[0].epoch, generation: 0, member: guestKey }],
        rosterBuckets: async () => [{ address: '0:' + '33'.repeat(32), epoch: made.epochs[0].epoch, generation: 0, member: made.self }],
        readRoster: async () => [lift], readSnapshot: async () => null, read: async () => [],
        forgetShards: (addresses: string[]) => { forgotten.push(...addresses); },
      },
    });
    await runtime.load();
    const [pass] = await runtime.sync();
    expect(pass.liftedNow).toEqual([hex(guestKey)]);
    expect(Object.keys(pass.record.seenSeq), 'the lifted member\'s paging marks are dropped, so their window is read again').not.toContain('0:' + '22'.repeat(32));
    expect(forgotten, 'and their lanes\' change marks with them').toContain('0:' + '22'.repeat(32));
    expect(pass.record.seenSeq['0:' + '33'.repeat(32)], 'MEASURED before: every mark of the room dropped').toBe(2);
    expect(forgotten, 'MEASURED before: every held lane forgotten').not.toContain('0:' + '33'.repeat(32));
  });

  it('GR-MUTE-01: an admin mutes and hides on the roster lane — one row each, believed at once, refused where the fold would refuse', async () => {
    const owner = identityFor(0x35);
    const { runtime, sent } = runtimeFor(owner);
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    const guest = identityFor(0x77);
    const other = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [{ groupKey: other, wallet: guest.wallet, keyId: guest.keyId, name: guest.name, x25519PublicKey: guest.x25519PublicKey, mlKem768PublicKey: guest.mlKem768PublicKey }]);
    await expect(runtime.mute(id, bytes(0x78)), 'not a member').rejects.toThrow(/not a member/);
    const before = sent.length;
    await expect(runtime.mute(id, record.self!)).rejects.toThrow(/owner/);
    const muted = await runtime.mute(id, other);
    expect(muted.muted.map(hex)).toEqual([hex(other)]);
    expect(sent.length).toBe(before + 1);
    expect(muted.pendingControl.at(-1)).toMatchObject({ kind: GROUP_KIND.MUTE, revert: { muted: [] } });
    await runtime.mute(id, other);
    expect(sent.length).toBe(before + 1);
    const lifted = await runtime.mute(id, other, { lift: true });
    expect(lifted.muted).toEqual([]);
    expect(sent.length).toBe(before + 2);
    await expect(runtime.hide(id, 'nonsense')).rejects.toThrow(/key/);
    const key = `${record.epochs[0].epoch}.0.${hex(other)}.7`;
    const hid = await runtime.hide(id, key, { excerpt: 'x'.repeat(200) });
    expect(hid.hidden[key].excerpt.length).toBe(GROUP_HIDE_EXCERPT_MAX);
    expect(sent.length).toBe(before + 3);
    expect(hid.pendingControl.at(-1)).toMatchObject({ kind: GROUP_KIND.HIDE });
    expect(runtime.controlPlan(id, GROUP_KIND.MUTE, { groupKey: other }).count).toBe(1);
    expect(runtime.controlPlan(id, GROUP_KIND.HIDE, { key, excerpt: 'x'.repeat(80) }).count).toBe(1);
    const stranger = identityFor(0x36);
    const theirs = runtimeFor(stranger);
    await theirs.runtime.adopt({
      groupId: id, key: hex(record.epochs[0].key), epoch: record.epochs[0].epoch, generation: 0,
      name: 'the kitchen', inviter: hex(record.self!), rosterKey: null, snapshot: null, root: record.root,
    } as any);
    await expect(theirs.runtime.mute(id, other)).rejects.toThrow(/only an admin/);
    await expect(theirs.runtime.hide(id, key)).rejects.toThrow(/only an admin/);
  });

  it('GR-RENAME-02: renaming costs one capsule on the roster lane, like naming an admin', async () => {
    const owner = identityFor(0x33);
    const { runtime } = runtimeFor(owner);
    const record = await runtime.create({ name: 'the kitchen' });
    const id = hex(record.groupId);
    const plan = runtime.controlPlan(id, GROUP_KIND.PROFILE, { name: 'a considerably longer room name' });
    expect(plan.count).toBe(1);
    expect(plan.parts[0].sizeClass).toBe(1);
  });


  const memberEntry = (who: any, groupKey: Uint8Array) => ({ groupKey, wallet: who.wallet, keyId: who.keyId, name: who.name, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey });
  const rosterLaneOf = (a: Uint8Array) => `0:${hex(a).slice(0, 2).repeat(32)}`;
  const rosterLane = (rosterRows: any[], extra: any = {}) => ({
    buckets: async () => [], readSnapshot: async () => null, read: async () => [],
    rosterBuckets: async ({ generation, epochs, adminPublicKeys }: any) => epochs.flatMap((epoch: number) => adminPublicKeys.map((a: Uint8Array) => ({ address: rosterLaneOf(a), epoch, generation, member: a, roster: true }))),
    readRoster: async ({ generation }: any) => rosterRows.filter((r) => r.generation === generation),
    ...extra,
  });

  it("GR-R5-01: a rekey lost to an earlier rival is made again even when the settle dropped this device's own REMOVE in the same pass — on the next pass that takes no key change", async () => {
    const admin = identityFor(0xc1);
    const other = identityFor(0xc2);
    const victim = identityFor(0xc3);
    const fourth = identityFor(0xc7);
    const rosterRows: any[] = [];
    const { runtime, store, sent } = runtimeFor(admin, { lane: rosterLane(rosterRows) });
    const record = await runtime.create({ name: 'lost cut' });
    const id = hex(record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    const victimKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: victim.vaultSeed, groupId: record.groupId }));
    const fourthKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: fourth.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(other, otherKey), memberEntry(victim, victimKey), memberEntry(fourth, fourthKey)]);
    await runtime.setAdmins(id, [record.self!, otherKey]);
    const shownRows = runtime.get(id)!.pendingControl;
    await ownRowsShown({ runtime, store }, id);
    const removed = await runtime.remove(id, victimKey, { cutReading: true });
    const own = removed.pendingControl.find((e: any) => e.kind === GROUP_KIND.REMOVE && e.rekey);
    expect(own, 'the cut is pending with its rekey material').toBeTruthy();
    const epoch = Math.floor(CLOCK / 86_400);
    const both = [{ groupKey: record.self!, x25519PublicKey: admin.x25519PublicKey, mlKem768PublicKey: admin.mlKem768PublicKey }, memberEntry(other, otherKey)];
    const ownEnvelope = await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: bytes(0x7e), members: [...both, memberEntry(fourth, fourthKey)] });
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(own.epoch), generation: Number(own.generation ?? 0), seq: Number(own.seq), kind: GROUP_KIND.REMOVE, roster: true,
      senderGroupKey: record.self!, sentAt: CLOCK, createdAt: CLOCK,
      payload: { groupKey: victimKey, generation: 1, envelope: ownEnvelope, sentAt: CLOCK },
    });
    const rivalEnvelope = await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: bytes(0x7d), members: [...both, memberEntry(victim, victimKey)] });
    rosterRows.push({
      address: rosterLaneOf(otherKey), epoch, generation: 0, seq: 1, kind: GROUP_KIND.REMOVE, roster: true,
      senderGroupKey: otherKey, sentAt: CLOCK - 100, createdAt: CLOCK - 100,
      payload: { groupKey: fourthKey, generation: 1, envelope: rivalEnvelope, sentAt: CLOCK - 100 },
    });
    const echo = (kind: number, payload: any, at: number) => {
      const e = shownRows.find((p: any) => p.kind === kind)!;
      rosterRows.push({ address: rosterLaneOf(record.self!), epoch: Number(e.epoch), generation: Number(e.generation ?? 0), seq: Number(e.seq), kind, roster: true, senderGroupKey: record.self!, sentAt: at, createdAt: at, payload: { ...payload, sentAt: at } });
    };
    echo(GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(other, otherKey), memberEntry(victim, victimKey), memberEntry(fourth, fourthKey)], sentAt: CLOCK - 300 })), CLOCK - 300);
    echo(GROUP_KIND.ADMIN, { admins: [record.self!, otherKey], owner: record.self! }, CLOCK - 200);
    const sentBefore = sent.length;
    const [pass, later] = await runtime.sync();
    expect(pass.record.pendingControl.some((e: any) => e.kind === GROUP_KIND.REMOVE && Number(e.seq) === Number(own.seq) && Number(e.epoch) === Number(own.epoch)), 'the own row was read back: settled').toBe(false);
    expect(pass.record.generationLost ?? [], 'the loss is answered, not carried').toEqual([]);
    expect((pass.record.lostRetry ?? []).map((e: any) => [e[0], e[2]]), 'kept, once deferred').toEqual([[hex(victimKey), 1]]);
    expect(removed.snapshot, 'written at the press').toMatchObject({ generation: 1 });
    expect(pass.record.snapshot, 'gone with the claim').toBeNull();
    expect(pass.record.pendingControl.some((e: any) => e.kind === GROUP_KIND.ROSTER && Number(e.generation) === 1), 'its pending roster too').toBe(false);
    expect(later, 'a second pass in the same sync').toBeTruthy();
    expect(sent.length, 'the cut was made again').toBeGreaterThan(sentBefore);
    expect(later.record.pendingControl.some((e: any) => e.kind === GROUP_KIND.REMOVE && e.rekey && Number(e.rekey.generation) > 1), 'from the winning generation, one further on').toBe(true);
    expect(later.record.members.some((m: any) => hex(m.groupKey) === hex(victimKey))).toBe(false);
    expect(later.record.lostRetry ?? [], 'nothing left to make').toEqual([]);
    expect(Object.keys(later.record.remadeAt ?? {}), 'counted once paid').toEqual([hex(victimKey)]);
  });

  it('GR-R200-01: under this device\'s own unjudged key change only its own roster is written, at the press; one whose send failed is written by the pass that sees the change on chain', async () => {
    const admin = identityFor(0xe1);
    const other = identityFor(0xe2);
    const victim = identityFor(0xe3);
    const fourth = identityFor(0xe4);
    const rosterRows: any[] = [];
    const sentHere: any[] = [];
    const send = async (messages: any[]) => { sentHere.push(...messages); };
    const { runtime, store } = runtimeFor(admin, { lane: rosterLane(rosterRows), send });
    const record = await runtime.create({ name: 'one cut' });
    const id = hex(record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    const victimKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: victim.vaultSeed, groupId: record.groupId }));
    const fourthKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: fourth.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(other, otherKey), memberEntry(victim, victimKey), memberEntry(fourth, fourthKey)]);
    const pressed = sentHere.length;
    const shownRows = runtime.get(id)!.pendingControl;
    await ownRowsShown({ runtime, store }, id);
    const removed = await runtime.remove(id, fourthKey, { cutReading: true });
    expect(removed.snapshot, 'the claim\'s roster, at the press').toMatchObject({ generation: 1 });
    expect(sentHere.length - pressed, 'the removal and its roster').toBeGreaterThan(1);
    await expect(runtime.remove(id, victimKey, { cutReading: true })).rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await expect(runtime.admit(id, [memberEntry(identityFor(0xe5), groupMemberPublicKey(await groupMemberSeed({ vaultSeed: identityFor(0xe5).vaultSeed, groupId: record.groupId })))])).rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await expect(runtime.mute(id, otherKey)).rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    const own = removed.pendingControl.find((e: any) => e.kind === GROUP_KIND.REMOVE && e.rekey);
    const stays = [{ groupKey: record.self!, x25519PublicKey: admin.x25519PublicKey, mlKem768PublicKey: admin.mlKem768PublicKey }, memberEntry(other, otherKey), memberEntry(victim, victimKey)];
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(own.epoch), generation: Number(own.generation ?? 0), seq: Number(own.seq), kind: GROUP_KIND.REMOVE, roster: true,
      senderGroupKey: record.self!, sentAt: CLOCK, createdAt: CLOCK,
      payload: { groupKey: fourthKey, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: unhex(own.rekey.key), members: stays }), sentAt: CLOCK },
    });
    const admitted = shownRows.find((p: any) => p.kind === GROUP_KIND.ADMIT)!;
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(admitted.epoch), generation: 0, seq: Number(admitted.seq), kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: record.self!, sentAt: CLOCK - 300, createdAt: CLOCK - 300,
      payload: { ...decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(other, otherKey), memberEntry(victim, victimKey), memberEntry(fourth, fourthKey)], sentAt: CLOCK - 300 })), sentAt: CLOCK - 300 },
    });
    const [pass] = await runtime.sync();
    expect(currentGroupEpoch(pass.record).speculative, 'confirmed').not.toBe(true);
    const before = sentHere.length;
    const cut = await runtime.remove(id, victimKey, { cutReading: true });
    expect(cut.snapshot, 'the roster went with it').toMatchObject({ generation: 2 });
    expect(sentHere.length).toBeGreaterThan(before);
  });

  it('GR-R201-01: a roster the press could not send is written by the pass that confirms the change', async () => {
    const admin = identityFor(0xe6);
    const other = identityFor(0xe7);
    const victim = identityFor(0xe8);
    const rosterRows: any[] = [];
    const sentHere: any[] = [];
    let refuseFrom = Number.POSITIVE_INFINITY;
    let sends = 0;
    const send = async (messages: any[]) => {
      sends += 1;
      if (sends >= refuseFrom) throw new Error('the send did not go');
      sentHere.push(...messages);
    };
    const { runtime, store } = runtimeFor(admin, { lane: rosterLane(rosterRows), send });
    const record = await runtime.create({ name: 'one cut, no roster' });
    const id = hex(record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    const victimKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: victim.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(other, otherKey), memberEntry(victim, victimKey)]);
    refuseFrom = sends + 2;
    const shownRows = runtime.get(id)!.pendingControl;
    await ownRowsShown({ runtime, store }, id);
    const removed = await runtime.remove(id, victimKey, { cutReading: true });
    refuseFrom = Number.POSITIVE_INFINITY;
    expect(removed.snapshot, 'no roster: its send failed').toBeNull();
    const own = removed.pendingControl.find((e: any) => e.kind === GROUP_KIND.REMOVE && e.rekey);
    const stays = [{ groupKey: record.self!, x25519PublicKey: admin.x25519PublicKey, mlKem768PublicKey: admin.mlKem768PublicKey }, memberEntry(other, otherKey)];
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(own.epoch), generation: Number(own.generation ?? 0), seq: Number(own.seq), kind: GROUP_KIND.REMOVE, roster: true,
      senderGroupKey: record.self!, sentAt: CLOCK, createdAt: CLOCK,
      payload: { groupKey: victimKey, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: unhex(own.rekey.key), members: stays }), sentAt: CLOCK },
    });
    const admitted = shownRows.find((p: any) => p.kind === GROUP_KIND.ADMIT)!;
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(admitted.epoch), generation: 0, seq: Number(admitted.seq), kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: record.self!, sentAt: CLOCK - 300, createdAt: CLOCK - 300,
      payload: { ...decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(other, otherKey), memberEntry(victim, victimKey)], sentAt: CLOCK - 300 })), sentAt: CLOCK - 300 },
    });
    const before = sentHere.length;
    const [pass] = await runtime.sync();
    expect(currentGroupEpoch(pass.record).speculative, 'confirmed').not.toBe(true);
    expect(sentHere.length, 'the roster written by the confirming pass').toBeGreaterThan(before);
    expect(runtime.get(id)!.snapshot, 'of the new generation').toMatchObject({ generation: 1 });
  });

  it('GR-R202-01: a removal that never landed, taken back, takes its claim\'s roster that did land with it', async () => {
    const admin = identityFor(0xf1);
    const other = identityFor(0xf2);
    const victim = identityFor(0xf3);
    let clock = CLOCK;
    const rosterRows: any[] = [];
    const { runtime, store } = runtimeFor(admin, { lane: rosterLane(rosterRows), now: () => clock });
    const record = await runtime.create({ name: 'a cut that did not land' });
    const id = hex(record.groupId);
    const selfHex = hex(record.self!);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    const victimKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: victim.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(other, otherKey), memberEntry(victim, victimKey)]);
    const admitted = runtime.get(id)!.pendingControl.find((p: any) => p.kind === GROUP_KIND.ADMIT)!;
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(admitted.epoch), generation: 0, seq: Number(admitted.seq), kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: record.self!, sentAt: CLOCK - 300, createdAt: CLOCK - 300,
      payload: { ...decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(other, otherKey), memberEntry(victim, victimKey)], sentAt: CLOCK - 300 })), sentAt: CLOCK - 300 },
    });
    await ownRowsShown({ runtime, store }, id);
    const removed = await runtime.remove(id, victimKey, { cutReading: true });
    const roster = removed.pendingControl.find((e: any) => e.kind === GROUP_KIND.ROSTER && Number(e.generation) === 1)!;
    expect(roster, 'the claim\'s roster, at the press').toBeTruthy();
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(roster.epoch), generation: 1, seq: Number(roster.seq), kind: GROUP_KIND.ROSTER, roster: true, senderGroupKey: record.self!, sentAt: CLOCK + 5, createdAt: CLOCK + 5,
      payload: { ...decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({ members: removed.members, admins: removed.admins, owner: removed.owner, name: removed.name, sentAt: CLOCK + 5 })), sentAt: CLOCK + 5 },
    });
    clock = CLOCK + 30;
    await runtime.sync();
    expect(runtime.get(id)!.controlRows.some((s: any) => Number(s.generation) === 1 && s.sender === selfHex), 'the roster read back and kept').toBe(true);
    clock = CLOCK + 700;
    const [pass] = await runtime.sync();
    expect(pass.record.pendingControl.some((e: any) => e.kind === GROUP_KIND.REMOVE), 'taken back').toBe(false);
    expect(pass.record.controlRows.some((s: any) => Number(s.generation) === 1 && s.sender === selfHex), 'the claim\'s roster gone with it').toBe(false);
    expect(pass.record.members.some((m: any) => hex(m.groupKey) === hex(victimKey)), 'the person never removed is in').toBe(true);
    expect(currentGroupEpoch(pass.record).generation).toBe(0);
  });

  it('GR-R207-01: a join token is a request of its moment — one from before its person went asks for nothing', async () => {
    const admin = identityFor(0xf6);
    const guest = identityFor(0xf7);
    const { runtime, store } = runtimeFor(admin);
    const record = await runtime.create({ name: 'a request of its moment' });
    const id = hex(record.groupId);
    const side = runtimeFor(guest);
    await side.runtime.adopt(runtime.secretFor(id));
    const token = parseGroupJoinToken(side.runtime.joinTokenFor(id))!;
    await runtime.admit(id, [token]);
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, token.groupKey);
    const before = await runtime.noteCandidate(id, { ...token, tokenAt: CLOCK - 60 });
    expect((before?.candidates ?? []).some((c: any) => hex(c.groupKey) === hex(token.groupKey)), 'from before the removal: nothing').toBe(false);
    const skewed = await runtime.noteCandidate(id, { ...token, tokenAt: CLOCK + 300 });
    expect((skewed?.members ?? []).some((m: any) => hex(m.groupKey) === hex(token.groupKey)), 'within the clock\'s slack: not let in').toBe(false);
    expect((skewed?.candidates ?? []).some((c: any) => hex(c.groupKey) === hex(token.groupKey)), 'listed').toBe(true);
    const fresh = await runtime.noteCandidate(id, { ...token, tokenAt: CLOCK + 700 });
    expect((fresh?.candidates ?? []).some((c: any) => hex(c.groupKey) === hex(token.groupKey)), 'a new request').toBe(true);
    const other = identityFor(0xf8);
    const otherSide = runtimeFor(other);
    await otherSide.runtime.adopt(runtime.secretFor(id));
    const otherToken = parseGroupJoinToken(otherSide.runtime.joinTokenFor(id))!;
    let clock = CLOCK - 10 * 86_400;
    const holder = runtimeFor(identityFor(0xfc), { now: () => clock });
    const heldRoom = await holder.runtime.create({ name: 'held for weeks' });
    const heldId = hex(heldRoom.groupId);
    const asker = runtimeFor(identityFor(0xfd));
    await asker.runtime.adopt(holder.runtime.secretFor(heldId));
    const askerToken = parseGroupJoinToken(asker.runtime.joinTokenFor(heldId))!;
    clock = CLOCK;
    const stale = await holder.runtime.noteCandidate(heldId, { ...askerToken, tokenAt: CLOCK - 8 * 86_400 });
    expect((stale?.members ?? []).some((m: any) => hex(m.groupKey) === hex(askerToken.groupKey)), 'eight days old: not let in').toBe(false);
    expect((stale?.candidates ?? []).some((c: any) => hex(c.groupKey) === hex(askerToken.groupKey)), 'listed, for a press').toBe(true);
    const notThere = await runtime.noteCandidate(id, { ...otherToken, tokenAt: CLOCK - 8 * 86_400 });
    expect((notThere?.candidates ?? []).some((c: any) => hex(c.groupKey) === hex(otherToken.groupKey)), 'a stranger\'s old request: listed').toBe(true);
    expect(readFileSync('web/group-runtime.mjs', 'utf8')).toContain('return !invite && now() - askedAt > GROUP_JOIN_REQUEST_FRESH_S && wentAt >= askedAt;');
    const week = await runtime.noteCandidate(id, { ...otherToken, tokenAt: CLOCK - 86_400 });
    expect((week?.candidates ?? []).some((c: any) => hex(c.groupKey) === hex(otherToken.groupKey)), 'a day old: asking').toBe(true);
    expect(readFileSync('web/group-store.mjs', 'utf8'), 'the replay\'s cap (MEASURED round 210)').toContain('if (next.members.length + added.length >= GROUP_MEMBERS_MAX) break;');
    const runtimeSource = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(runtimeSource).toContain('const spentAt = Math.max(Number(groupAdmittedAt(record, groupKey, { seated: false }) ?? 0), removedAt);');
    expect(readFileSync('web/app.js', 'utf8')).toContain("void noteGroupJoinFromText(message.text, thread, Math.floor(Number(message.createdAtMs ?? 0) / 1000));");
  });

  it('GR-R210-01: at a priced door a payment lets nobody in — listed paid, marked by the passes and the recheck, let in by a press', async () => {
    const admin = identityFor(0xf9);
    let answer: any = { paid: true };
    let clock = CLOCK;
    const { runtime } = runtimeFor(admin, { readEntryPayment: async () => answer, now: () => clock });
    const record = await runtime.create({ name: 'a priced door' });
    const id = hex(record.groupId);
    await runtime.setEntryFee(id, '1000000000');
    const tokenOf = async (fill: number) => { const side = runtimeFor(identityFor(fill)); await side.runtime.adopt(runtime.secretFor(id)); return parseGroupJoinToken(side.runtime.joinTokenFor(id))!; };
    const keyIs = (key: Uint8Array) => (c: any) => hex(c.groupKey) === hex(key);
    const old = await tokenOf(0xfa);
    const before = await runtime.noteCandidate(id, { ...old, tokenAt: CLOCK - 3_600 });
    expect((before?.members ?? []).some(keyIs(old.groupKey)), 'paid: not let in').toBe(false);
    expect((before?.candidates ?? []).find(keyIs(old.groupKey))?.paid, 'listed, paid').toBe(true);
    await runtime.sync();
    await runtime.sync();
    expect(runtime.get(id)!.members.some(keyIs(old.groupKey)), 'two passes on: not let in').toBe(false);
    const unanswered = await tokenOf(0xfe);
    answer = null;
    const quiet = await runtime.noteCandidate(id, { ...unanswered, tokenAt: CLOCK - 60 });
    expect((quiet?.candidates ?? []).find(keyIs(unanswered.groupKey))?.paid, 'not answered').toBeNull();
    answer = { paid: true };
    clock = CLOCK + 120;
    await runtime.sync();
    await runtime.sync();
    const rechecked = runtime.get(id)!;
    expect(rechecked.members.some(keyIs(unanswered.groupKey)), 'the recheck lets nobody in').toBe(false);
    expect(rechecked.candidates.find(keyIs(unanswered.groupKey))?.paid, 'marked paid').toBe(true);
    const again = await runtime.noteCandidate(id, { ...old, tokenAt: clock + 5 });
    expect((again?.members ?? []).some(keyIs(old.groupKey)), 'asked again: listed').toBe(false);
    const seated = await runtime.admit(id, [runtime.get(id)!.candidates.find(keyIs(old.groupKey))]);
    expect(seated.members.some(keyIs(old.groupKey)), 'pressed: in').toBe(true);
    const source = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(source.split('await admitUnlocked(').length - 1, 'two admissions without a press').toBe(2);
    expect(source).not.toContain('pressOnly');
    const store = readFileSync('web/group-store.mjs', 'utf8');
    expect(store).toContain("if (keys.every((key) => Number(kept[key instanceof Uint8Array ? hex(key) : String(key).toLowerCase()] ?? 0) >= Number(at))) return record;");
    expect(store).toContain('const madeHere = members.filter((m) => !seatedByHex.has(hex(m.groupKey))).map((m) => m.groupKey);');
    expect(store).toContain('next = noteSeated(next, stood, rosterAt);');
    expect(store).toContain("for (const m of entry.members ?? []) delete seatedAt[String(m?.groupKey ?? '').toLowerCase()];");
  });

  it('GR-R212-01: a join request is its key\'s own only when that key signed it, over the wallet its conversation knows', async () => {
    const admin = identityFor(0xe9);
    let answer: any = { paid: true };
    const { runtime } = runtimeFor(admin, { readEntryPayment: async () => answer });
    const record = await runtime.create({ name: 'a signed door' });
    const id = hex(record.groupId);
    await runtime.setEntryFee(id, '1000000000');
    const sideOf = async (fill: number) => { const side = runtimeFor(identityFor(fill)); await side.runtime.adopt(runtime.secretFor(id)); return side.runtime; };
    const keyIs = (key: Uint8Array) => (c: any) => hex(c.groupKey) === hex(key);
    const member = await sideOf(0xea);
    const token = parseGroupJoinToken(member.joinTokenFor(id))!;
    expect(token.signature, 'signed').toBeInstanceOf(Uint8Array);
    const asked = parseGroupJoinToken(await member.askTokenFor(id))!;
    expect(verifyGroupJoin({ groupId: record.groupId, groupKey: asked.groupKey, wallet: asked.wallet ?? '', x25519PublicKey: asked.x25519PublicKey, mlKem768PublicKey: asked.mlKem768PublicKey, signature: asked.signature! }), 'a link\'s request: signed').toBe(true);
    expect(verifyGroupJoin({ groupId: record.groupId, groupKey: token.groupKey, wallet: token.wallet ?? '', x25519PublicKey: token.x25519PublicKey, mlKem768PublicKey: token.mlKem768PublicKey, signature: token.signature! })).toBe(true);
    expect(verifyGroupJoin({ groupId: record.groupId, groupKey: token.groupKey, wallet: '', x25519PublicKey: token.x25519PublicKey, mlKem768PublicKey: token.mlKem768PublicKey, signature: token.signature! }), 'wallet left out').toBe(false);
    const replayed = await runtime.noteCandidate(id, { ...token, wallet: identityFor(0xed).wallet, keyId: identityFor(0xed).keyId, tokenAt: CLOCK + 4 });
    expect((replayed?.candidates ?? []).some(keyIs(token.groupKey)), 'another conversation\'s wallet: nothing').toBe(false);
    const walletless = await runtime.noteCandidate(id, { ...token, wallet: null, signedWallet: token.wallet, keyId: 'a-first-contact', tokenAt: CLOCK + 4 });
    expect((walletless?.candidates ?? []).some(keyIs(token.groupKey)), 'a conversation that knows no wallet: nothing').toBe(false);
    const identityPoint = new Uint8Array(32); identityPoint[0] = 1;
    const forgedSmall = new Uint8Array(64); forgedSmall.set(identityPoint, 0);
    expect(verifyGroupJoin({ groupId: record.groupId, groupKey: identityPoint, wallet: '', signature: forgedSmall }), 'the identity point').toBe(false);
    expect(isValidGroupKey(identityPoint), 'nor a seat').toBe(false);
    expect(isValidGroupKey(token.groupKey), 'a seat\'s own key is one').toBe(true);
    const stranger = identityFor(0xeb);
    const forgedPair = { ...token, x25519PublicKey: stranger.x25519PublicKey, mlKem768PublicKey: stranger.mlKem768PublicKey, wallet: stranger.wallet, keyId: stranger.keyId };
    const forged = await runtime.noteCandidate(id, { ...forgedPair, tokenAt: CLOCK + 5 });
    expect((forged?.candidates ?? []).some(keyIs(token.groupKey)), 'a signature that is not the key\'s: nothing').toBe(false);
    const { signature: _dropped, ...unsignedPair } = forgedPair;
    const unsigned = await runtime.noteCandidate(id, { ...unsignedPair, tokenAt: CLOCK + 5 });
    expect((unsigned?.candidates ?? []).some(keyIs(token.groupKey)), 'unsigned: nothing').toBe(false);
    const { signature: _droppedOwn, ...unsignedOwn } = token;
    const ownUnsigned = await runtime.noteCandidate(id, { ...unsignedOwn, tokenAt: CLOCK + 5 });
    expect((ownUnsigned?.candidates ?? []).some(keyIs(token.groupKey)), 'its own pair, unsigned: nothing').toBe(false);
    await runtime.sync();
    expect(runtime.get(id)!.members.some(keyIs(token.groupKey)), 'nor by a pass').toBe(false);
    const own = await runtime.noteCandidate(id, { ...token, tokenAt: CLOCK + 6 });
    const row = (own?.candidates ?? []).find(keyIs(token.groupKey));
    expect([row?.paid, row?.signed, row ? hex(row.x25519PublicKey) : null], 'its own: listed').toEqual([true, true, hex(token.x25519PublicKey!)]);
    expect((own?.members ?? []).some(keyIs(token.groupKey)), 'not let in by itself').toBe(false);
    const seat = (await runtime.admit(id, [row])).members.find(keyIs(token.groupKey));
    expect(hex(seat.x25519PublicKey), 'under its own pair').toBe(hex(token.x25519PublicKey!));
    const waiting = await sideOf(0xec);
    const waitingToken = parseGroupJoinToken(waiting.joinTokenFor(id))!;
    answer = null;
    await runtime.noteCandidate(id, { ...waitingToken, tokenAt: CLOCK - 3_600 });
    answer = { paid: true };
    const other = await runtime.noteCandidate(id, { ...waitingToken, wallet: stranger.wallet, keyId: stranger.keyId, tokenAt: CLOCK + 7 });
    const still = (other?.candidates ?? []).find(keyIs(waitingToken.groupKey));
    expect([still?.paid, still?.wallet], 'untouched').toEqual([null, waitingToken.wallet]);
    const source = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(source).toContain('const parked = (record) => (record.candidates ?? []).filter((c) => c.declined !== true && Boolean(matchPendingGroupInvite(record, c))');
    expect(source).toContain('&& !requestSpent(record, c.groupKey, groupCandidateAskedAt(c), matchPendingGroupInvite(record, c))');
    expect(source).toContain("try { await requests.remove(hex(current.groupId), hex(c.groupKey)); } catch (error) { note('requests', error); }");
  });

  it('GR-R213-01: an unsigned request is nobody\'s — for a key the room pinned, under any pair and any wallet', async () => {
    const admin = identityFor(0xd6);
    const { runtime, store } = runtimeFor(admin);
    const record = await runtime.create({ name: 'a pinned door' });
    const id = hex(record.groupId);
    const side = runtimeFor(identityFor(0xd7));
    await side.runtime.adopt(runtime.secretFor(id));
    const token = parseGroupJoinToken(side.runtime.joinTokenFor(id))!;
    await runtime.admit(id, [token]);
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, token.groupKey);
    const keyIs = (c: any) => hex(c.groupKey) === hex(token.groupKey);
    const stranger = identityFor(0xd8);
    const { signature: _gone, ...unsigned } = token;
    const forged = await runtime.noteCandidate(id, { ...unsigned, x25519PublicKey: stranger.x25519PublicKey, mlKem768PublicKey: stranger.mlKem768PublicKey, tokenAt: CLOCK + 900 });
    expect((forged?.candidates ?? []).some(keyIs), 'another pair, unsigned: not listed').toBe(false);
    const ownPair = await runtime.noteCandidate(id, { ...unsigned, wallet: stranger.wallet, keyId: stranger.keyId, tokenAt: CLOCK + 900 });
    expect((ownPair?.candidates ?? []).some(keyIs), 'its own pair, unsigned, another wallet: not listed').toBe(false);
    const signed = await runtime.noteCandidate(id, { ...token, tokenAt: CLOCK + 900 });
    expect((signed?.candidates ?? []).some(keyIs), 'signed: listed').toBe(true);
    const source = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(source).toContain('if (!wallet || !(candidate.signature instanceof Uint8Array) || !verifyGroupJoin({');
  });

  it('GR-R214-01: a "not yet" older than the recheck\'s half hour is asked again by a request newer than it, and not by the old one', async () => {
    const admin = identityFor(0xc1);
    let answer: any = { paid: false };
    let reads = 0;
    let clock = CLOCK;
    const { runtime } = runtimeFor(admin, { now: () => clock, readEntryPayment: async () => { reads += 1; return answer; } });
    const record = await runtime.create({ name: 'asked again' });
    const id = hex(record.groupId);
    await runtime.setEntryFee(id, '1000000000');
    const asker = await signedAsk(identityFor(0xc2), record.groupId);
    await runtime.noteCandidate(id, { ...asker, tokenAt: CLOCK - 5 });
    expect(reads).toBe(1);
    clock = CLOCK + 2_400;
    answer = { paid: true };
    await runtime.noteCandidate(id, { ...asker, tokenAt: CLOCK - 5 });
    expect(reads, 'the old request read again: not asked').toBe(1);
    const again = await runtime.noteCandidate(id, { ...asker, tokenAt: clock - 10 });
    expect(reads, 'MEASURED round 214: a request asked again was not read').toBe(2);
    expect(again.candidates[0].paid).toBe(true);
    expect(again.candidates[0].againAt, 'the row asks from the newest request (round 215, 217)').toBe(clock - 10);
    expect(again.members.some((m: any) => hex(m.groupKey) === hex(asker.groupKey)), 'and waits for a press').toBe(false);
  });

  it('GR-R214-02: somebody seated whose leave waits may ask to come back — listed, kept by a relaunch, and a press lets them in again, the leave written down first', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0xc3);
    let clock = CLOCK;
    const device = runtimeFor(owner, { store: recordStore, requests, now: () => clock });
    const record = await device.runtime.create({ name: 'a leave that waits' });
    const id = hex(record.groupId);
    const ask = await signedAsk(identityFor(0xc4), record.groupId);
    await device.runtime.admit(id, [ask]);
    const blob: any = await recordStore.get(id);
    blob.leaving = { [hex(ask.groupKey)]: CLOCK + 60 };
    await recordStore.put(id, blob);
    clock = CLOCK + 120;
    const { runtime } = runtimeFor(owner, { store: recordStore, requests, now: () => clock });
    await runtime.load();
    expect(runtime.get(id).leaving?.[hex(ask.groupKey)]).toBe(CLOCK + 60);
    const older = await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK + 30 });
    expect(older.candidates ?? [], 'from before the leave: nothing').toEqual([]);
    const listed = await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK + 120 });
    expect(listed.candidates.map((c: any) => hex(c.groupKey))).toEqual([hex(ask.groupKey)]);
    await runtime.sync();
    expect((await requests.list(id)).map((c: any) => c.groupKey), 'a pass keeps it').toEqual([hex(ask.groupKey)]);
    const { runtime: reopened } = runtimeFor(owner, { store: recordStore, requests, now: () => clock });
    await reopened.load();
    expect(reopened.get(id).candidates.map((c: any) => hex(c.groupKey)), 'a relaunch keeps it').toEqual([hex(ask.groupKey)]);
    expect(reopened.controlPlan(id, GROUP_KIND.REMOVE, { leave: true, groupKey: ask.groupKey }).count).toBe(1);
    const kept = await reopened.admit(id, [reopened.get(id).candidates[0]]);
    expect(kept.members.some((m: any) => hex(m.groupKey) === hex(ask.groupKey))).toBe(true);
    expect(kept.leaving?.[hex(ask.groupKey)], 'no leave waits').toBeUndefined();
    const kinds = kept.pendingControl.map((e: any) => e.kind);
    const admitAt = kinds.lastIndexOf(GROUP_KIND.ADMIT);
    expect(kinds[admitAt - 1], 'the write-down before the admission').toBe(GROUP_KIND.REMOVE);
    expect(kept.pendingControl[admitAt - 1].ackOf).toBe(hex(ask.groupKey));
    expect(await requests.list(id)).toEqual([]);
  });

  it('GR-R214-03: a relaunch drops a stored request no key signed, and one its person was seated after', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0xc5);
    const { runtime } = runtimeFor(owner, { store: recordStore, requests });
    const record = await runtime.create({ name: 'a queue kept clean' });
    const id = hex(record.groupId);
    const signed = await signedAsk(identityFor(0xc6), record.groupId);
    const unsigned = await signedAsk(identityFor(0xc7), record.groupId);
    const spent = await signedAsk(identityFor(0xc8), record.groupId);
    await requests.add(id, { ...serializeGroupCandidate({ ...signed, at: CLOCK - 100 }), sg: 1 });
    await requests.add(id, serializeGroupCandidate({ ...unsigned, at: CLOCK - 100 }));
    await requests.add(id, { ...serializeGroupCandidate({ ...spent, at: CLOCK - 100 }), sg: 1 });
    const blob: any = await recordStore.get(id);
    blob.seatedAt = { [hex(spent.groupKey)]: CLOCK - 50 };
    await recordStore.put(id, blob);
    const { runtime: reopened } = runtimeFor(owner, { store: recordStore, requests });
    await reopened.load();
    expect(reopened.get(id).candidates.map((c: any) => hex(c.groupKey))).toEqual([hex(signed.groupKey)]);
    expect((await requests.list(id)).map((c: any) => c.groupKey)).toEqual([hex(signed.groupKey)]);
  });

  it('GR-R214-04: an admission taken back puts its person back in the queue as a request the door took — a relaunch keeps it', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0xc9);
    let clock = CLOCK;
    const { runtime } = runtimeFor(owner, { store: recordStore, requests, now: () => clock });
    const record = await runtime.create({ name: 'taken back' });
    const id = hex(record.groupId);
    const ask = await signedAsk(identityFor(0xca), record.groupId);
    await runtime.noteCandidate(id, ask);
    await runtime.admit(id, [runtime.get(id).candidates[0]]);
    expect(await requests.list(id)).toEqual([]);
    clock = CLOCK + 700;
    await runtime.sync();
    expect(runtime.get(id).members.some((m: any) => hex(m.groupKey) === hex(ask.groupKey)), 'taken back').toBe(false);
    expect((await requests.list(id)).map((c: any) => [c.groupKey, c.sg]), 'back in the queue, signed').toEqual([[hex(ask.groupKey), 1]]);
    const { runtime: reopened } = runtimeFor(owner, { store: recordStore, requests, now: () => clock });
    await reopened.load();
    expect(reopened.get(id).candidates.map((c: any) => hex(c.groupKey)), 'MEASURED round 214: the relaunch dropped a row no key signed').toEqual([hex(ask.groupKey)]);
  });

  it('GR-R215-01: a request an admission at or after it answered leaves the list and the stored queue, though its person is gone again in the same pass', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0xcb);
    const coadmin = identityFor(0xcc);
    const asker = identityFor(0xcd);
    const rosterRows: any[] = [];
    const { runtime } = runtimeFor(owner, { store: recordStore, requests, lane: rosterLane(rosterRows) });
    const record = await runtime.create({ name: 'answered elsewhere' });
    const id = hex(record.groupId);
    const coadminKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: coadmin.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(coadmin, coadminKey)]);
    await runtime.setAdmins(id, [record.self!, coadminKey]);
    const echo = (kind: number, payload: any, at: number) => {
      const e = runtime.get(id)!.pendingControl.find((p: any) => p.kind === kind)!;
      rosterRows.push({ address: rosterLaneOf(record.self!), epoch: Number(e.epoch), generation: Number(e.generation ?? 0), seq: Number(e.seq), kind, roster: true, senderGroupKey: record.self!, sentAt: at, createdAt: at, payload: { ...payload, sentAt: at } });
    };
    echo(GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(coadmin, coadminKey)], sentAt: CLOCK - 400 })), CLOCK - 400);
    echo(GROUP_KIND.ADMIN, { admins: [record.self!, coadminKey], owner: record.self! }, CLOCK - 350);
    await runtime.sync();
    const ask = await signedAsk(asker, record.groupId);
    await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK - 300 });
    expect(runtime.get(id)!.candidates.map((c: any) => hex(c.groupKey))).toEqual([hex(ask.groupKey)]);
    const epoch = Math.floor(CLOCK / 86_400);
    rosterRows.push({
      address: rosterLaneOf(coadminKey), epoch, generation: 0, seq: 1, kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: coadminKey, sentAt: CLOCK - 200, createdAt: CLOCK - 200,
      payload: decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(asker, ask.groupKey)], sentAt: CLOCK - 200 })),
    });
    rosterRows.push({
      address: rosterLaneOf(coadminKey), epoch, generation: 0, seq: 2, kind: GROUP_KIND.REMOVE, roster: true, senderGroupKey: coadminKey, sentAt: CLOCK - 100, createdAt: CLOCK - 100,
      payload: { groupKey: ask.groupKey, generation: 0, envelope: null, leave: true, sentAt: CLOCK - 100 },
    });
    await runtime.sync();
    expect(runtime.get(id)!.members.some((m: any) => hex(m.groupKey) === hex(ask.groupKey)), 'let in and gone again').toBe(false);
    expect(runtime.get(id)!.candidates, 'off the list').toEqual([]);
    expect(await requests.list(id), 'MEASURED round 215: the stored row stayed, and a relaunch listed the leaver as asking').toEqual([]);
    const { runtime: reopened } = runtimeFor(owner, { store: recordStore, requests });
    await reopened.load();
    expect(reopened.get(id).candidates).toEqual([]);
  });

  it('GR-R216-01: a request asked again moves its moment in a priced room too — paid, declined, or not due for a look', async () => {
    const admin = identityFor(0xd9);
    let clock = CLOCK;
    const { runtime } = runtimeFor(admin, { now: () => clock, readEntryPayment: async () => ({ paid: true }) });
    const record = await runtime.create({ name: 'asked again, paid' });
    const id = hex(record.groupId);
    await runtime.setEntryFee(id, '1000000000');
    const ask = await signedAsk(identityFor(0xda), record.groupId);
    await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK - 500 });
    expect(runtime.get(id)!.candidates[0]).toMatchObject({ paid: true, tokenAt: CLOCK - 500 });
    clock = CLOCK + 60;
    const again = await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK + 30 });
    expect(again.candidates[0].againAt, 'MEASURED round 216: a paid row kept its first moment').toBe(CLOCK + 30);
    await runtime.declineCandidate(id, ask.groupKey);
    const declined = await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK + 50 });
    expect(declined.candidates[0]).toMatchObject({ declined: true, againAt: CLOCK + 50 });
  });

  it('GR-R216-02: a removal only a co-admin\'s roster dated spends nobody\'s request; this device\'s removal after an admission spends what was asked between them', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0xdb);
    const { runtime } = runtimeFor(owner, { store: recordStore, requests });
    const record = await runtime.create({ name: 'heard apart' });
    const id = hex(record.groupId);
    const ask = await signedAsk(identityFor(0xdc), record.groupId);
    const blob: any = await recordStore.get(id);
    blob.heardRemovals = { ['ab'.repeat(32)]: { [hex(ask.groupKey)]: CLOCK - 100 } };
    await recordStore.put(id, blob);
    const { runtime: heard } = runtimeFor(owner, { store: recordStore, requests });
    await heard.load();
    const listed = await heard.noteCandidate(id, { ...ask, tokenAt: CLOCK - 300 });
    expect(listed.candidates.map((c: any) => hex(c.groupKey)), 'heard apart: the request stands').toEqual([hex(ask.groupKey)]);
    await heard.sync();
    expect(heard.get(id)!.candidates.map((c: any) => hex(c.groupKey)), 'and the pass keeps it').toEqual([hex(ask.groupKey)]);
    const other = await signedAsk(identityFor(0xdd), record.groupId);
    const seatedBlob: any = await recordStore.get(id);
    seatedBlob.seatedAt = { ...(seatedBlob.seatedAt ?? {}), [hex(other.groupKey)]: CLOCK - 200 };
    seatedBlob.removals = { ...(seatedBlob.removals ?? {}), [hex(other.groupKey)]: CLOCK - 50 };
    await recordStore.put(id, seatedBlob);
    const { runtime: later } = runtimeFor(owner, { store: recordStore, requests });
    await later.load();
    expect(later.get(id).seatedAt?.[hex(other.groupKey)], 'the seat date read back').toBe(CLOCK - 200);
    const between = await later.noteCandidate(id, { ...other, tokenAt: CLOCK - 100 });
    expect((between.candidates ?? []).some((c: any) => hex(c.groupKey) === hex(other.groupKey)), 'asked between the seat and the removal: spent').toBe(false);
  });

  it('GR-R217-01: a request asked again after its person was let in and removed is that newer request — no answer from before, no decline', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0xe1);
    const coadmin = identityFor(0xe2);
    const payer = identityFor(0xe3);
    const declinedOne = identityFor(0xe4);
    const lateNoOne = identityFor(0xe7);
    const rosterRows: any[] = [];
    const paidAt = CLOCK - 450;
    let clock = CLOCK;
    const readEntryPayment = async ({ since }: any) => ({ paid: Number(since ?? 0) < paidAt });
    const { runtime } = runtimeFor(owner, { store: recordStore, requests, lane: rosterLane(rosterRows), readEntryPayment, now: () => clock });
    const record = await runtime.create({ name: 'asked again after a removal' });
    const id = hex(record.groupId);
    const coadminKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: coadmin.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(coadmin, coadminKey)]);
    await runtime.setAdmins(id, [record.self!, coadminKey]);
    const echo = (kind: number, payload: any, at: number) => {
      const e = runtime.get(id)!.pendingControl.find((p: any) => p.kind === kind)!;
      rosterRows.push({ address: rosterLaneOf(record.self!), epoch: Number(e.epoch), generation: Number(e.generation ?? 0), seq: Number(e.seq), kind, roster: true, senderGroupKey: record.self!, sentAt: at, createdAt: at, payload: { ...payload, sentAt: at } });
    };
    echo(GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(coadmin, coadminKey)], sentAt: CLOCK - 700 })), CLOCK - 700);
    echo(GROUP_KIND.ADMIN, { admins: [record.self!, coadminKey], owner: record.self! }, CLOCK - 650);
    await runtime.setEntryFee(id, '1000000000');
    await runtime.sync();
    const ask = await signedAsk(payer, record.groupId);
    const other = await signedAsk(declinedOne, record.groupId);
    const late = await signedAsk(lateNoOne, record.groupId);
    await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK - 500 });
    await runtime.noteCandidate(id, { ...other, tokenAt: CLOCK - 500 });
    await runtime.noteCandidate(id, { ...late, tokenAt: CLOCK - 500 });
    await runtime.declineCandidate(id, other.groupKey);
    const rowOf = (key: Uint8Array) => runtime.get(id)!.candidates.find((c: any) => hex(c.groupKey) === hex(key));
    expect(rowOf(ask.groupKey)).toMatchObject({ paid: true });
    expect(rowOf(other.groupKey)).toMatchObject({ declined: true });
    await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK - 100 });
    await runtime.noteCandidate(id, { ...other, tokenAt: CLOCK - 100 });
    await runtime.noteCandidate(id, { ...late, tokenAt: CLOCK - 100 });
    await runtime.declineCandidate(id, late.groupKey);
    const epoch = Math.floor(CLOCK / 86_400);
    rosterRows.push({
      address: rosterLaneOf(coadminKey), epoch, generation: 0, seq: 1, kind: GROUP_KIND.ADMIT, roster: true, senderGroupKey: coadminKey, sentAt: CLOCK - 300, createdAt: CLOCK - 300,
      payload: decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(payer, ask.groupKey), memberEntry(declinedOne, other.groupKey), memberEntry(lateNoOne, late.groupKey)], sentAt: CLOCK - 300 })),
    });
    rosterRows.push({
      address: rosterLaneOf(coadminKey), epoch, generation: 0, seq: 2, kind: GROUP_KIND.REMOVE, roster: true, senderGroupKey: coadminKey, sentAt: CLOCK - 200, createdAt: CLOCK - 200,
      payload: { groupKey: ask.groupKey, generation: 0, envelope: null, sentAt: CLOCK - 200 },
    });
    rosterRows.push({
      address: rosterLaneOf(coadminKey), epoch, generation: 0, seq: 3, kind: GROUP_KIND.REMOVE, roster: true, senderGroupKey: coadminKey, sentAt: CLOCK - 190, createdAt: CLOCK - 190,
      payload: { groupKey: other.groupKey, generation: 0, envelope: null, sentAt: CLOCK - 190 },
    });
    rosterRows.push({
      address: rosterLaneOf(coadminKey), epoch, generation: 0, seq: 4, kind: GROUP_KIND.REMOVE, roster: true, senderGroupKey: coadminKey, sentAt: CLOCK - 180, createdAt: CLOCK - 180,
      payload: { groupKey: late.groupKey, generation: 0, envelope: null, sentAt: CLOCK - 180 },
    });
    clock = CLOCK + 60;
    await runtime.sync();
    expect(runtime.get(id)!.members.some((m: any) => hex(m.groupKey) === hex(ask.groupKey)), 'let in and removed').toBe(false);
    const paidRow = rowOf(ask.groupKey);
    expect(paidRow, 'the newer request still asks').toBeTruthy();
    expect([paidRow.paid, paidRow.tokenAt, paidRow.againAt], 'MEASURED round 217: "paid" from before the removal stood').toEqual([null, CLOCK - 100, undefined]);
    expect(paidRow.at, 'listed anew, for the pass\'s half-hour look (round 218)').toBe(CLOCK + 60);
    expect(rowOf(late.groupKey), 'a no given to the re-ask stands').toMatchObject({ declined: true, tokenAt: CLOCK - 100 });
    const declinedRow = rowOf(other.groupKey);
    expect([declinedRow?.declined, declinedRow?.tokenAt], 'MEASURED round 217: the decline of the first request hid the new one').toEqual([undefined, CLOCK - 100]);
    const afterPass = (await requests.list(id)).find((c: any) => c.groupKey === hex(ask.groupKey));
    expect([afterPass?.ta, afterPass?.p, afterPass?.ag], 'stored as the newer request by the pass').toEqual([CLOCK - 100, undefined, undefined]);
    expect(await runtime.checkEntryPayment(id, ask.groupKey)).toBe(false);
    expect(rowOf(ask.groupKey).paid).toBe(false);
    const stored = (await requests.list(id)).find((c: any) => c.groupKey === hex(ask.groupKey));
    expect([stored?.ta, stored?.p, stored?.ag], 'stored as that newer request').toEqual([CLOCK - 100, false, undefined]);
  });

  it('GR-R217-02: a relaunch takes a stored row asked again after its person was let in as that newer request — no answer, no decline', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0xe5);
    const { runtime } = runtimeFor(owner, { store: recordStore, requests });
    const record = await runtime.create({ name: 'asked again, relaunched' });
    const id = hex(record.groupId);
    const ask = await signedAsk(identityFor(0xe6), record.groupId);
    await requests.add(id, { ...serializeGroupCandidate({ ...ask, at: CLOCK - 400, tokenAt: CLOCK - 400, againAt: CLOCK - 100, paid: true, declined: true }), sg: 1 });
    const blob: any = await recordStore.get(id);
    blob.seatedAt = { [hex(ask.groupKey)]: CLOCK - 300 };
    await recordStore.put(id, blob);
    const { runtime: reopened } = runtimeFor(owner, { store: recordStore, requests });
    await reopened.load();
    const row = reopened.get(id).candidates[0];
    expect([row.tokenAt, row.againAt, row.paid, row.declined]).toEqual([CLOCK - 100, undefined, null, undefined]);
    const stored = (await requests.list(id))[0];
    expect([stored.ta, stored.ag, stored.p, stored.d]).toEqual([CLOCK - 100, undefined, undefined, undefined]);
  });

  it('GR-R218-01: a removal of a key the room never seated, a week on, gives no declined request back as new', async () => {
    const queueStore = createMemoryGroupRecordStore();
    const recordStore = createMemoryGroupRecordStore();
    const requests = createGroupRequestQueue(queueStore);
    const owner = identityFor(0xe8);
    const { runtime } = runtimeFor(owner, { store: recordStore, requests });
    const record = await runtime.create({ name: 'a no that stands' });
    const id = hex(record.groupId);
    const ask = await signedAsk(identityFor(0xe9), record.groupId);
    await requests.add(id, { ...serializeGroupCandidate({ ...ask, at: CLOCK - 8 * 86_400, tokenAt: CLOCK - 8 * 86_400, againAt: CLOCK - 100, paid: true, declined: true }), sg: 1 });
    const blob: any = await recordStore.get(id);
    blob.goneAt = { [hex(ask.groupKey)]: CLOCK - 50 };
    await recordStore.put(id, blob);
    const { runtime: reopened } = runtimeFor(owner, { store: recordStore, requests });
    await reopened.load();
    expect(reopened.get(id).candidates[0], 'MEASURED round 218: the decline was undone on every app of the owner').toMatchObject({ declined: true });
  });

  it('GR-R218-02: the room tells how many passes read its roster clean — a refused read is not one', async () => {
    let rosterFails = false;
    let failAddress = '';
    const owner = identityFor(0xea);
    const { runtime } = runtimeFor(owner, {
      lane: {
        buckets: async () => [], readSnapshot: async () => null, read: async () => [],
        rosterBuckets: async ({ epochs, adminPublicKeys }: any) => epochs.flatMap((epoch: number) => adminPublicKeys.map((a: Uint8Array) => ({ address: rosterLaneOf(a), epoch, generation: 0, member: a, roster: true }))),
        readRoster: async ({ onShardFailed }: any) => { if (rosterFails) onShardFailed(failAddress, new Error('429')); return []; },
      },
    });
    const record = await runtime.create({ name: 'read clean' });
    const id = hex(record.groupId);
    failAddress = rosterLaneOf(record.self!);
    expect(runtime.readsClean(id)).toBe(0);
    await runtime.sync();
    expect(runtime.readsClean(id), 'a clean read').toBe(1);
    rosterFails = true;
    await runtime.sync();
    expect(runtime.readsClean(id), 'MEASURED round 218: a refused read let a press go on as if the room were read').toBe(1);
  });

  it('GR-R219-01: this device\'s own leave that did not land is written again into the head generation — once a generation', async () => {
    const recordStore = createMemoryGroupRecordStore();
    const owner = identityFor(0xeb);
    const { runtime: maker } = runtimeFor(owner, { store: recordStore });
    const made = await maker.create({ name: 'a leave that did not land' });
    const id = hex(made.groupId);
    const blob: any = await recordStore.get(id);
    blob.leftAt = CLOCK - 30; blob.leftHere = true;
    await recordStore.put(id, blob);
    const sent: any[] = [];
    const { runtime } = runtimeFor(owner, { store: recordStore, lane: rosterLane([]), send: async (messages: any[]) => { sent.push(...messages); } });
    await runtime.load();
    expect(runtime.get(id).members.some((m: any) => hex(m.groupKey) === hex(runtime.get(id).self))).toBe(true);
    await runtime.sync();
    expect(sent.length, 'written again').toBeGreaterThan(0);
    expect(runtime.get(id).leaveSent?.generation).toBe(0);
    const once = sent.length;
    await runtime.sync();
    expect(sent.length, 'not again within the generation').toBe(once);
  });

  it('GR-R219-02: a leave is written down over a roster read clean, not after a pass a lane was refused in', async () => {
    let rosterFails = true;
    let failAddress = '';
    const recordStore = createMemoryGroupRecordStore();
    const owner = identityFor(0xed);
    const { runtime, sent } = runtimeFor(owner, {
      store: recordStore,
      lane: {
        buckets: async () => [], readSnapshot: async () => null, read: async () => [],
        rosterBuckets: async ({ epochs, adminPublicKeys }: any) => epochs.flatMap((epoch: number) => adminPublicKeys.map((a: Uint8Array) => ({ address: rosterLaneOf(a), epoch, generation: 0, member: a, roster: true }))),
        readRoster: async ({ onShardFailed }: any) => { if (rosterFails) onShardFailed(failAddress, new Error('429')); return []; },
      },
    });
    const record = await runtime.create({ name: 'written down over a clean read' });
    const id = hex(record.groupId);
    failAddress = rosterLaneOf(record.self!);
    const leaver = await signedAsk(identityFor(0xee), record.groupId);
    await runtime.admit(id, [leaver]);
    const blob: any = await recordStore.get(id);
    blob.leaving = { [hex(leaver.groupKey)]: CLOCK - 60 };
    await recordStore.put(id, blob);
    await runtime.load();
    await runtime.sync();
    const before = sent.length;
    await runtime.ackLeaves(id);
    expect(sent.length, 'MEASURED round 219: written down over a refused read, after another admin\'s press had answered it').toBe(before);
    rosterFails = false;
    await runtime.sync();
    await runtime.ackLeaves(id);
    expect(sent.length, 'over a clean read: written down').toBeGreaterThan(before);
  });

  it('GR-R220-01: a leave its write-down answered has landed — the app let in again since does not write it again', async () => {
    const recordStore = createMemoryGroupRecordStore();
    const owner = identityFor(0xf0);
    const { runtime: maker } = runtimeFor(owner, { store: recordStore });
    const made = await maker.create({ name: 'a leave answered' });
    const id = hex(made.groupId);
    const blob: any = await recordStore.get(id);
    blob.leftAt = CLOCK - 300; blob.leftHere = true; blob.goneAt = { ...(blob.goneAt ?? {}), [hex(made.self!)]: CLOCK - 200 };
    await recordStore.put(id, blob);
    const sent: any[] = [];
    const { runtime } = runtimeFor(owner, { store: recordStore, lane: rosterLane([]), send: async (messages: any[]) => { sent.push(...messages); } });
    await runtime.load();
    expect(runtime.get(id).members.some((m: any) => hex(m.groupKey) === hex(made.self!))).toBe(true);
    await runtime.sync();
    expect(runtime.readsClean(id), 'a clean read').toBe(1);
    expect(sent.length, 'MEASURED round 220: written again, written down again — the person out on every device').toBe(0);
  });

  it('GR-R220-02: the generation a leave went into is kept with the record — a reload writes the same leave no second time', async () => {
    const recordStore = createMemoryGroupRecordStore();
    const owner = identityFor(0xf1);
    const { runtime } = runtimeFor(owner, { store: recordStore });
    const made = await runtime.create({ name: 'kept across a reload' });
    const id = hex(made.groupId);
    await runtime.leave(id);
    const sent: any[] = [];
    const { runtime: reloaded } = runtimeFor(owner, { store: recordStore, lane: rosterLane([]), send: async (messages: any[]) => { sent.push(...messages); } });
    await reloaded.load();
    expect(reloaded.get(id).leaveSent, 'MEASURED round 220: memory only — after a reload the leave went out again, paid').toEqual({ generation: 0, at: CLOCK });
    await reloaded.sync();
    expect(sent.length).toBe(0);
  });

  it('GR-R220-03: a snapshot pointer past tomorrow points at nothing — at the door, and on a record that holds one', async () => {
    const owner = identityFor(0xf2);
    const recordStore = createMemoryGroupRecordStore();
    const { runtime: maker } = runtimeFor(owner, { store: recordStore });
    const made = await maker.create({ name: 'a pointer far ahead' });
    const id = hex(made.groupId);
    const today = Math.floor(CLOCK / 86_400);
    const secret: any = maker.secretFor(id);
    const far = { epoch: today + 1000, generation: Number(secret.generation), admin: hex(made.self!), seq: 1, parts: 1 };
    const { runtime: invitee } = runtimeFor(identityFor(0xf3));
    const taken = await invitee.adopt({ ...secret, snapshot: far });
    expect(taken.snapshot, 'MEASURED round 220: held, never dropped — every pass unclean, the Leave press refused for good').toBeNull();
    expect(taken.snapshotApplied).toBe(true);
    expect(taken.rosterCursor, 'the roster read from the horizon, as with no pointer').toBe(today - GROUP_ROSTER_HORIZON_DAYS);
    const { runtime: other } = runtimeFor(identityFor(0xf4));
    expect((await other.adopt({ ...secret, snapshot: { ...far, epoch: today } })).snapshot?.epoch, 'one within reach is kept').toBe(today);
    const blob: any = await recordStore.get(id);
    blob.snapshot = { ...far, at: 0 }; blob.snapshotApplied = false;
    await recordStore.put(id, blob);
    const { runtime: device } = runtimeFor(owner, { store: recordStore, lane: rosterLane([]) });
    await device.load();
    expect(device.secretFor(id).snapshot, 'MEASURED round 221: handed in every invite, each invitee hearing nobody').toBeNull();
    await device.sync();
    expect(device.get(id).snapshotApplied).toBe(true);
    expect(device.readsClean(id), 'and the room read clean').toBe(1);
    expect(device.get(id).snapshot, 'MEASURED round 221: kept, read as a snapshot taken that day — none taken again').toBeNull();
    const source = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(source).toContain('        generation: link.generation, epoch: link.epoch, key: link.key, rosterKey, stamp: rekey.stamp ?? null, snapshot: null,');
    expect(source).toContain('        if (!Number.isSafeInteger(snapshot.epoch) || snapshot.epoch > groupEpochFromSeconds(now()) + 1) snapshot = null;');
  });

  it('GR-R220-04: over a read a lane was refused in, no leave is written down — a day old or not; over the next clean read they are', async () => {
    const recordStore = createMemoryGroupRecordStore();
    const owner = identityFor(0xf5);
    let failAddress = '';
    let refused = true;
    const { runtime } = runtimeFor(owner, {
      store: recordStore,
      lane: {
        buckets: async () => [], readSnapshot: async () => null, read: async () => [],
        rosterBuckets: async ({ epochs, adminPublicKeys }: any) => epochs.flatMap((epoch: number) => adminPublicKeys.map((a: Uint8Array) => ({ address: rosterLaneOf(a), epoch, generation: 0, member: a, roster: true }))),
        readRoster: async ({ onShardFailed }: any) => { if (refused) onShardFailed(failAddress, new Error('429')); return []; },
      },
    });
    const record = await runtime.create({ name: 'never read clean' });
    const id = hex(record.groupId);
    failAddress = rosterLaneOf(record.self!);
    const fresh = await signedAsk(identityFor(0xf6), record.groupId);
    const old = await signedAsk(identityFor(0xf7), record.groupId);
    await runtime.admit(id, [fresh]);
    await runtime.admit(id, [old]);
    const blob: any = await recordStore.get(id);
    blob.leaving = { [hex(fresh.groupKey)]: CLOCK - 60, [hex(old.groupKey)]: CLOCK - 86_401 };
    await recordStore.put(id, blob);
    await runtime.load();
    await runtime.sync();
    expect(runtime.readsClean(id)).toBe(0);
    const pending = () => (runtime.get(id).pendingControl ?? []).filter((e: any) => e.ackOf).map((e: any) => e.ackOf);
    await runtime.ackLeaves(id);
    expect(pending(), 'MEASURED round 221: a day on, written down over a read that missed the press answering it — the member let back in was out on every device').toEqual([]);
    refused = false;
    await runtime.sync();
    await runtime.ackLeaves(id);
    expect(pending(), 'over a clean read: both, in one row, the oldest first').toEqual([hex(old.groupKey)]);
  });

  it('GR-R221-01: a handed key of a change read over a refused lane waits for a pass that reads the roster clean', async () => {
    const admin = identityFor(0xe1);
    const other = identityFor(0xe2);
    const victim = identityFor(0xe3);
    const rosterRows: any[] = [];
    let refuse = false;
    const { runtime } = runtimeFor(admin, {
      lane: {
        buckets: async () => [], readSnapshot: async () => null, read: async () => [],
        rosterBuckets: async ({ generation, epochs, adminPublicKeys }: any) => epochs.flatMap((epoch: number) => adminPublicKeys.map((a: Uint8Array) => ({ address: rosterLaneOf(a), epoch, generation, member: a, roster: true }))),
        readRoster: async ({ generation, adminPublicKeys, onShardFailed }: any) => {
          if (refuse) onShardFailed(rosterLaneOf(adminPublicKeys[0]), new Error('429'));
          return rosterRows.filter((r) => r.generation === generation);
        },
      },
    });
    const record = await runtime.create({ name: 'a handed key over a refused lane' });
    const id = hex(record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    const victimKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: victim.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(other, otherKey), memberEntry(victim, victimKey)]);
    await runtime.setAdmins(id, [record.self!, otherKey]);
    const echo = (kind: number, payload: any, at: number) => {
      const e = runtime.get(id)!.pendingControl.find((p: any) => p.kind === kind)!;
      rosterRows.push({ address: rosterLaneOf(record.self!), epoch: Number(e.epoch), generation: Number(e.generation ?? 0), seq: Number(e.seq), kind, roster: true, senderGroupKey: record.self!, sentAt: at, createdAt: at, payload: { ...payload, sentAt: at } });
    };
    echo(GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(other, otherKey), memberEntry(victim, victimKey)], sentAt: CLOCK - 300 })), CLOCK - 300);
    echo(GROUP_KIND.ADMIN, { admins: [record.self!, otherKey], owner: record.self! }, CLOCK - 200);
    await runtime.sync();
    expect(runtime.readsClean(id), 'the roster read clean today: the cursor at today').toBe(1);
    const epoch = Math.floor(CLOCK / 86_400);
    const newKey = bytes(0x6c);
    const everyone = [{ groupKey: record.self!, x25519PublicKey: admin.x25519PublicKey, mlKem768PublicKey: admin.mlKem768PublicKey }, memberEntry(other, otherKey)];
    rosterRows.push({
      address: rosterLaneOf(otherKey), epoch, generation: 0, seq: 1, kind: GROUP_KIND.REMOVE, roster: true,
      senderGroupKey: otherKey, sentAt: CLOCK - 100, createdAt: CLOCK - 100,
      payload: { groupKey: victimKey, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey, members: everyone }), sentAt: CLOCK - 100 },
    });
    refuse = true;
    await runtime.sync();
    expect(currentGroupEpoch(runtime.get(id)).generation, 'read over a refused lane: the change waits').toBe(0);
    await runtime.adopt({ ...runtime.secretFor(id), generation: 1, epoch, key: hex(newKey), rosterKey: 'ab'.repeat(32), snapshot: null }, { from: other.wallet });
    expect(currentGroupEpoch(runtime.get(id)).generation, 'MEASURED round 221: taken over the refused read — a change every other device refused, the owner split off for good').toBe(0);
    refuse = false;
    await runtime.sync();
    expect(currentGroupEpoch(runtime.get(id)).generation, 'over a clean read: taken').toBe(1);
  });

  it('GR-R221-02: a snapshot pointer is measured against the clock once it is trusted — a good one is kept before', async () => {
    const owner = identityFor(0xfa);
    const recordStore = createMemoryGroupRecordStore();
    const { runtime: maker } = runtimeFor(owner, { store: recordStore });
    const made = await maker.create({ name: 'a restore before the clock' });
    const id = hex(made.groupId);
    const head = Math.floor(CLOCK / 86_400);
    const blob: any = await recordStore.get(id);
    blob.snapshot = { epoch: head + 2, generation: 0, admin: hex(made.self!), seq: 1, parts: 1, at: 0 };
    blob.snapshotApplied = false;
    await recordStore.put(id, blob);
    const { runtime: device } = runtimeFor(owner, { store: recordStore, lane: rosterLane([]), now: () => CLOCK + 3 * 86_400, clock: { trusted: () => false } });
    await device.load();
    await device.sync();
    expect(device.get(id).snapshotApplied, 'MEASURED round 221: dropped as past tomorrow — the roster read from the horizon, no base').toBe(false);
    expect(device.get(id).snapshot?.epoch).toBe(head + 2);
    const { runtime: behind } = runtimeFor(owner, { store: recordStore, lane: rosterLane([]), now: () => CLOCK - 5 * 86_400, clock: { trusted: () => false } });
    await behind.load();
    await behind.sync();
    expect(behind.get(id).snapshotApplied).toBe(false);
  });

  async function roomWithAChange(rosterRows: any[]) {
    const owner = identityFor(0xe5);
    const co = identityFor(0xe6);
    const [v1, v2] = [identityFor(0xe8), identityFor(0xe9)];
    const { runtime: ownerSide } = runtimeFor(owner);
    const record = await ownerSide.create({ name: 'a change and a newcomer' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const [coKey, v1Key, v2Key] = [await keyOf(co), await keyOf(v1), await keyOf(v2)];
    const day = Math.floor(CLOCK / 86_400);
    const at = (s: number) => CLOCK - 1_000 + s;
    const rowOf = (sender: Uint8Array, kind: number, payload: any, seq: number, s: number) => ({
      address: rosterLaneOf(sender), epoch: day, generation: 0, seq, kind, roster: true, senderGroupKey: sender, sentAt: at(s), createdAt: at(s), payload: { ...payload, sentAt: at(s) },
    });
    const seal = (who: any, key: Uint8Array) => ({ groupKey: key, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey });
    rosterRows.push(rowOf(record.self!, GROUP_KIND.ROSTER, decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({
      members: [memberEntry(owner, record.self!), memberEntry(co, coKey), memberEntry(v1, v1Key), memberEntry(v2, v2Key)],
      admins: [record.self!, coKey], owner: record.self!, name: 'a change and a newcomer', sentAt: at(1),
    })), 50, 1));
    const roomKey = bytes(0x51);
    rosterRows.push(rowOf(record.self!, GROUP_KIND.REMOVE, {
      groupKey: v1Key, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: roomKey, members: [seal(owner, record.self!), seal(co, coKey), seal(v2, v2Key)] }),
    }, 52, 3));
    const handed = (from: any, key: Uint8Array, to: Uint8Array | null = null) => [{ ...ownerSide.secretFor(id), generation: 1, epoch: day, key: hex(key), rosterKey: 'ab'.repeat(32), snapshot: null, ...(to ? { for: hex(to) } : {}) }, { from: from.wallet }];
    const cardOf = () => ({ ...ownerSide.secretFor(id), snapshot: null, at: CLOCK - 2_000 });
    const keyOfIn = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    return { owner, co, ownerSide, record, id, day, coKey, v2Key, roomKey, rowOf, seal, handed, cardOf, keyOfIn };
  }

  it('GR-R222-01: a change sealed to this device where its own fold has it on no list is not taken — by the pass or from a handover', async () => {
    const rosterRows: any[] = [];
    const { co, owner, record, id, coKey, v2Key, roomKey, rowOf, seal, handed, cardOf } = await roomWithAChange(rosterRows);
    const newcomer = identityFor(0xe7);
    const newcomerKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: newcomer.vaultSeed, groupId: record.groupId }));
    const rival = bytes(0x52);
    rosterRows.push(rowOf(coKey, GROUP_KIND.REMOVE, {
      groupKey: v2Key, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: rival, members: [seal(owner, record.self!), seal(co, coKey), seal(newcomer, newcomerKey)] }),
    }, 1, 4));
    const { runtime: side } = runtimeFor(newcomer, { lane: rosterLane(rosterRows) });
    await side.adopt(cardOf());
    await side.sync();
    expect(side.readsClean(id), 'a clean read').toBe(1);
    expect(currentGroupEpoch(side.get(id)).generation, 'MEASURED round 222: taken — the newcomer on a key nobody else held, for good').toBe(0);
    await side.adopt(...(handed(co, rival, newcomerKey) as [any, any]));
    expect(currentGroupEpoch(side.get(id)).generation).toBe(0);
    await side.adopt(...(handed(owner, roomKey, newcomerKey) as [any, any]));
    expect(currentGroupEpoch(side.get(id)).generation).toBe(1);
    expect(hex(currentGroupEpoch(side.get(id)).key), 'on the room key').toBe(hex(roomKey));
  });

  it('GR-R222-02: a device not let in takes no key handed over — eight offers of a co-admin are nothing, and the owner fresh invite replaces the room at once', async () => {
    const rosterRows: any[] = [];
    const { co, owner, id, roomKey, handed, cardOf, keyOfIn } = await roomWithAChange(rosterRows);
    const newcomer = identityFor(0xe7);
    const newcomerKey = await keyOfIn(newcomer);
    const store = createMemoryGroupRecordStore();
    const { runtime: first } = runtimeFor(newcomer, { store, lane: rosterLane(rosterRows) });
    await first.adopt(cardOf());
    await first.sync();
    expect(currentGroupEpoch(first.get(id)).generation).toBe(0);
    const { runtime: next } = runtimeFor(newcomer, { store, lane: rosterLane(rosterRows) });
    await next.load();
    for (let i = 0; i < 8; i += 1) await next.adopt(...(handed(co, bytes(0x60 + i), newcomerKey) as [any, any]));
    expect(currentGroupEpoch(next.get(id)).generation, 'MEASURED round 222: parked, they pushed the room key out at every launch').toBe(0);
    await next.adopt(...(handed(owner, roomKey, newcomerKey) as [any, any]));
    expect(hex(currentGroupEpoch(next.get(id)).key)).toBe(hex(roomKey));
    await next.sync();
    expect(hex(currentGroupEpoch(next.get(id)).key)).toBe(hex(roomKey));
    expect(readFileSync('web/group-runtime.mjs', 'utf8').split('parkOffer(groupIdHex, secret, from);').length - 1).toBe(2);
  });

  it('GR-R223-01: a later change waits while an earlier one, still waiting here, is not told — an admission in the old lanes does not put it through', async () => {
    const rosterRows: any[] = [];
    const { co, owner, record, id, coKey, v2Key, roomKey, rowOf, seal, handed, cardOf } = await roomWithAChange(rosterRows);
    const newcomer = identityFor(0xe7);
    const newcomerKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: newcomer.vaultSeed, groupId: record.groupId }));
    rosterRows.push(rowOf(coKey, GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(newcomer, newcomerKey)], sentAt: CLOCK - 1_000 + 4 })), 1, 4));
    const rival = bytes(0x53);
    rosterRows.push(rowOf(coKey, GROUP_KIND.REMOVE, {
      groupKey: v2Key, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: rival, members: [seal(owner, record.self!), seal(co, coKey), seal(newcomer, newcomerKey)] }),
    }, 2, 5));
    const { runtime: side } = runtimeFor(newcomer, { lane: rosterLane(rosterRows) });
    await side.adopt(cardOf());
    await side.sync();
    expect(side.readsClean(id), 'a clean read').toBe(1);
    expect(side.get(id).members.some((m: any) => hex(m.groupKey) === hex(newcomerKey)), 'seated here by the row in the old lanes').toBe(true);
    expect(side.get(id).letIn ?? false, 'by an admin it never answered: not let in').toBe(false);
    expect(currentGroupEpoch(side.get(id)).generation, 'MEASURED round 223: taken — the newcomer on a key nobody else held, for good').toBe(0);
    await side.adopt(...(handed(co, rival, newcomerKey) as [any, any]));
    expect(currentGroupEpoch(side.get(id)).generation).toBe(0);
    await side.adopt(...(handed(owner, roomKey, newcomerKey) as [any, any]));
    expect(hex(currentGroupEpoch(side.get(id)).key), 'on the room key').toBe(hex(roomKey));
  });

  it('GR-R223-02: a change sealed to a newcomer before its admission landed is taken — the earliest change of its generation, its own entry opening it', async () => {
    const owner = identityFor(0xe5);
    const co = identityFor(0xe6);
    const [v1, v2] = [identityFor(0xe8), identityFor(0xe9)];
    const newcomer = identityFor(0xe7);
    const { runtime: ownerSide } = runtimeFor(owner);
    const record = await ownerSide.create({ name: 'a change over an admission in flight' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const [coKey, v1Key, v2Key, newcomerKey] = [await keyOf(co), await keyOf(v1), await keyOf(v2), await keyOf(newcomer)];
    const day = Math.floor(CLOCK / 86_400);
    const at = (s: number) => CLOCK - 1_000 + s;
    const rowOf = (sender: Uint8Array, kind: number, payload: any, seq: number, s: number) => ({
      address: rosterLaneOf(sender), epoch: day, generation: 0, seq, kind, roster: true, senderGroupKey: sender, sentAt: at(s), createdAt: at(s), payload: { ...payload, sentAt: at(s) },
    });
    const seal = (who: any, key: Uint8Array) => ({ groupKey: key, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey });
    const rosterRows: any[] = [rowOf(record.self!, GROUP_KIND.ROSTER, decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({
      members: [memberEntry(owner, record.self!), memberEntry(co, coKey), memberEntry(v1, v1Key), memberEntry(v2, v2Key)],
      admins: [record.self!, coKey], owner: record.self!, name: 'a change over an admission in flight', sentAt: at(1),
    })), 50, 1)];
    const roomKey = bytes(0x55);
    rosterRows.push(rowOf(record.self!, GROUP_KIND.REMOVE, {
      groupKey: v1Key, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: roomKey, members: [seal(owner, record.self!), seal(co, coKey), seal(v2, v2Key), seal(newcomer, newcomerKey)] }),
    }, 51, 2));
    const { runtime: side } = runtimeFor(newcomer, { lane: rosterLane(rosterRows) });
    await side.adopt({ ...ownerSide.secretFor(id), snapshot: null, at: CLOCK - 2_000 }, { from: owner.wallet });
    await side.sync();
    expect(side.get(id).members.some((m: any) => hex(m.groupKey) === hex(newcomerKey)), 'not seated on its own fold').toBe(false);
    expect(hex(currentGroupEpoch(side.get(id)).key), 'MEASURED rounds 223 and 227: waited on — a newcomer whose admission was lost, seated by the change, held off the room for good').toBe(hex(roomKey));
  });

  it('GR-R223-03: a fresh invite from the conversation the first invite came in replaces a room not let in yet — a card of the key it holds does not', async () => {
    const rosterRows: any[] = [];
    const { co, ownerSide, id, day, roomKey, cardOf, keyOfIn } = await roomWithAChange(rosterRows);
    const newcomer = identityFor(0xe7);
    const newcomerKey = await keyOfIn(newcomer);
    const { runtime: side } = runtimeFor(newcomer, { lane: rosterLane(rosterRows) });
    await side.adopt(cardOf(), { from: co.wallet });
    await side.sync();
    expect(side.get(id).invitedFrom).toBe(co.wallet);
    await side.adopt({ ...ownerSide.secretFor(id, { for: hex(newcomerKey) }), generation: 1, epoch: day, key: hex(roomKey), rosterKey: 'ab'.repeat(32), snapshot: null }, { from: co.wallet });
    expect(hex(currentGroupEpoch(side.get(id)).key), 'MEASURED round 223: a card took the place of the key waiting — off the room key').toBe(hex(roomKey));
    const taken = side.get(id);
    await side.adopt({ ...ownerSide.secretFor(id, { for: hex(newcomerKey) }), at: CLOCK + 60, generation: 1, epoch: day + 1, key: hex(bytes(0x71)), rosterKey: 'ab'.repeat(32), snapshot: null }, { from: co.wallet });
    notReplaced(side.get(id), taken);
  });

  it('GR-R223-04: a newcomer admitted after a change it cannot judge waits on it, told — a later change sealed to it is not taken, and the owner fresh invite brings it onto the room key', async () => {
    const owner = identityFor(0xe5);
    const co = identityFor(0xe6);
    const [v1, v2, v3] = [identityFor(0xe8), identityFor(0xe9), identityFor(0xea)];
    const newcomer = identityFor(0xe7);
    const { runtime: ownerSide } = runtimeFor(owner);
    const record = await ownerSide.create({ name: 'after a change it cannot judge' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const [coKey, v1Key, v2Key, v3Key, newcomerKey] = [await keyOf(co), await keyOf(v1), await keyOf(v2), await keyOf(v3), await keyOf(newcomer)];
    const day = Math.floor(CLOCK / 86_400);
    const at = (s: number) => CLOCK - 1_000 + s;
    const rowOf = (sender: Uint8Array, kind: number, payload: any, seq: number, s: number) => ({
      address: rosterLaneOf(sender), epoch: day, generation: 0, seq, kind, roster: true, senderGroupKey: sender, sentAt: at(s), createdAt: at(s), payload: { ...payload, sentAt: at(s) },
    });
    const seal = (who: any, key: Uint8Array) => ({ groupKey: key, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey });
    const rosterRows: any[] = [rowOf(record.self!, GROUP_KIND.ROSTER, decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({
      members: [memberEntry(owner, record.self!), memberEntry(co, coKey), memberEntry(v1, v1Key), memberEntry(v2, v2Key), memberEntry(v3, v3Key)],
      admins: [record.self!, coKey], owner: record.self!, name: 'after a change it cannot judge', sentAt: at(1),
    })), 50, 1)];
    const roomKey = bytes(0x56);
    rosterRows.push(rowOf(coKey, GROUP_KIND.REMOVE, {
      groupKey: v1Key, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: roomKey, members: [seal(owner, record.self!), seal(co, coKey), seal(v2, v2Key), seal(v3, v3Key)] }),
    }, 1, 2));
    rosterRows.push(rowOf(record.self!, GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(newcomer, newcomerKey)], sentAt: at(3) })), 51, 3));
    const { runtime: side } = runtimeFor(newcomer, { lane: rosterLane(rosterRows) });
    await side.adopt({ ...ownerSide.secretFor(id), snapshot: null, at: CLOCK - 2_000 }, { from: owner.wallet });
    await side.sync();
    expect(side.get(id).letIn ?? false, 'MEASURED round 227: let in by an admission written after a change of the next generation, it took a later change of that generation sealed to it — a fork').toBe(false);
    expect(currentGroupEpoch(side.get(id)).generation).toBe(0);
    expect(side.get(id).keyLeftOut, 'told: it waits for a fresh invite').toMatchObject({ by: hex(coKey), generation: 1 });
    rosterRows.push(rowOf(coKey, GROUP_KIND.REMOVE, {
      groupKey: v2Key, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: bytes(0x57), members: [seal(owner, record.self!), seal(co, coKey), seal(v3, v3Key), seal(newcomer, newcomerKey)] }),
    }, 2, 5));
    await side.sync();
    expect(currentGroupEpoch(side.get(id)).generation).toBe(0);
    const rosterKey = await groupRosterKey({ key: roomKey, groupId: record.groupId, generation: 1 });
    await side.adopt({ ...ownerSide.secretFor(id, { for: hex(newcomerKey) }), generation: 1, epoch: day, key: hex(roomKey), rosterKey: hex(rosterKey), snapshot: null }, { from: owner.wallet });
    expect(hex(currentGroupEpoch(side.get(id)).key)).toBe(hex(roomKey));
  });

  it('GR-R224-01: a change judged by the key of an entry off its list that does not check out is neither taken nor refused — the handed key decides', async () => {
    const owner = identityFor(0xe5);
    const co = identityFor(0xe6);
    const [v1, v2] = [identityFor(0xe8), identityFor(0xe9)];
    const newcomer = identityFor(0xe7);
    const { runtime: ownerSide } = runtimeFor(owner);
    const record = await ownerSide.create({ name: 'an entry off the list' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const [coKey, v1Key, v2Key, newcomerKey] = [await keyOf(co), await keyOf(v1), await keyOf(v2), await keyOf(newcomer)];
    const day = Math.floor(CLOCK / 86_400);
    const at = (s: number) => CLOCK - 1_000 + s;
    const rowOf = (sender: Uint8Array, kind: number, payload: any, seq: number, s: number) => ({
      address: rosterLaneOf(sender), epoch: day, generation: 0, seq, kind, roster: true, senderGroupKey: sender, sentAt: at(s), createdAt: at(s), payload: { ...payload, sentAt: at(s) },
    });
    const seal = (who: any, key: Uint8Array) => ({ groupKey: key, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey });
    const rosterRows: any[] = [rowOf(record.self!, GROUP_KIND.ROSTER, decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({
      members: [memberEntry(owner, record.self!), memberEntry(co, coKey), memberEntry(v1, v1Key), memberEntry(v2, v2Key)],
      admins: [record.self!, coKey], owner: record.self!, name: 'an entry off the list', sentAt: at(1),
    })), 50, 1)];
    const sealed = await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: bytes(0x58), members: [seal(owner, record.self!), seal(co, coKey), seal(v2, v2Key), seal(newcomer, newcomerKey)] });
    const order = [hex(record.self!), hex(coKey), hex(v2Key), hex(newcomerKey)].sort();
    const junked = Uint8Array.from(sealed);
    junked[44 + (order.indexOf(hex(v2Key)) + 1) * 1156 - 1] ^= 0xff;
    rosterRows.push(rowOf(coKey, GROUP_KIND.REMOVE, { groupKey: v1Key, generation: 1, envelope: junked }, 1, 2));
    const { runtime: side } = runtimeFor(newcomer, { lane: rosterLane(rosterRows) });
    await side.adopt({ ...ownerSide.secretFor(id), snapshot: null });
    await side.sync();
    const storeModule: any = await import('../web/group-store.mjs');
    expect(storeModule.pendingGroupRekeyStamps(side.get(id)).length, 'MEASURED round 224: refused for good by the key of its own entry — the handover of the room key then linked nothing').toBe(1);
    expect(currentGroupEpoch(side.get(id)).generation).toBe(0);
  });

  it('GR-R224-02: a device not let in yet is told nothing of a change it is not on — and takes no key change before it is let in', async () => {
    const rosterRows: any[] = [];
    const { co, owner, ownerSide, record, id, coKey, v2Key, rowOf, seal } = await roomWithAChange(rosterRows);
    const newcomer = identityFor(0xe7);
    const newcomerKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: newcomer.vaultSeed, groupId: record.groupId }));
    rosterRows.push(rowOf(coKey, GROUP_KIND.REMOVE, {
      groupKey: v2Key, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: bytes(0x59), members: [seal(owner, record.self!), seal(co, coKey), seal(newcomer, newcomerKey)] }),
    }, 1, 4));
    const { runtime: side } = runtimeFor(newcomer, { lane: rosterLane(rosterRows) });
    await side.adopt({ ...ownerSide.secretFor(id), snapshot: null });
    await side.sync();
    expect(currentGroupEpoch(side.get(id)).generation, 'not let in: a co-admin change is not taken').toBe(0);
    expect(side.get(id).keyLeftOut ?? null, 'nor told: a fresh invite comes instead').toBeNull();
  });

  it('GR-R225-01: a press lets in a device that holds the room current key, sends one behind a fresh invite, and hands the key to one that held no room', async () => {
    const admin = identityFor(0xd5);
    const store = createMemoryGroupRecordStore();
    const { runtime } = runtimeFor(admin, { store, lane: rosterLane([]) });
    const record = await runtime.create({ name: 'the press' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const victim = identityFor(0xd6);
    await runtime.admit(id, [memberEntry(victim, await keyOf(victim))]);
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, await keyOf(victim), { cutReading: true });
    await chainShows({ runtime, store }, id);
    expect(currentGroupEpoch(runtime.get(id)).generation, 'the room on generation 1').toBe(1);
    const [current, behind, none] = [identityFor(0xd7), identityFor(0xd8), identityFor(0xd9)];
    const asks = {
      current: { ...memberEntry(current, await keyOf(current)), heldGeneration: 1 },
      behind: { ...memberEntry(behind, await keyOf(behind)), heldGeneration: 0 },
      none: memberEntry(none, await keyOf(none)),
    };
    await runtime.admit(id, [asks.current, asks.behind, asks.none]);
    const after = runtime.get(id);
    const seated = (who: any) => after.members.some((m: any) => hex(m.groupKey) === hex(who.groupKey));
    expect(seated(asks.current), 'holds the current key: let in').toBe(true);
    expect(seated(asks.behind), 'MEASURED rounds 221–225: let in behind, it waited for a key handed over, and a rival change took it off the room').toBe(false);
    expect(seated(asks.none), 'held no room: let in').toBe(true);
    const owed = runtime.accessOwed();
    const owedOf = (who: any) => owed.find((o: any) => o.groupKeyHex === hex(who.groupKey)) ?? null;
    expect(owedOf(asks.current), 'nothing to hand over').toBeNull();
    expect(owedOf(asks.behind), 'a fresh invite owed').toMatchObject({ reinvite: true, member: false });
    expect(owedOf(asks.none), 'the key handed over, as a new room').toMatchObject({ member: true });
    expect(owedOf(asks.none).reinvite ?? false).toBe(false);
    expect((after.pendingInvites ?? []).find((i: any) => i.wallet === behind.wallet), 'its answer will be an invite answer').toMatchObject({ generation: 1 });
  });

  it('GR-R225-03: a request says the generation its device holds, kept with it across a reload — the press sends one behind a fresh invite', async () => {
    const admin = identityFor(0xda);
    const store = createMemoryGroupRecordStore();
    const queueStore = createMemoryGroupRecordStore();
    const { runtime } = runtimeFor(admin, { store, lane: rosterLane([]), requests: createGroupRequestQueue(queueStore) });
    const record = await runtime.create({ name: 'a request behind' });
    const id = hex(record.groupId);
    const victim = identityFor(0xdb);
    await runtime.admit(id, [memberEntry(victim, groupMemberPublicKey(await groupMemberSeed({ vaultSeed: victim.vaultSeed, groupId: record.groupId })))]);
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, groupMemberPublicKey(await groupMemberSeed({ vaultSeed: victim.vaultSeed, groupId: record.groupId })), { cutReading: true });
    await chainShows({ runtime, store }, id);
    const asker = identityFor(0xdc);
    const ask = { ...(await signedAsk(asker, record.groupId)), heldGeneration: 0 };
    await runtime.noteCandidate(id, ask);
    expect((runtime.get(id).candidates ?? []).find((c: any) => hex(c.groupKey) === hex(ask.groupKey))?.heldGeneration, 'noted with the generation it holds').toBe(0);
    const { runtime: again } = runtimeFor(admin, { store, lane: rosterLane([]), requests: createGroupRequestQueue(queueStore) });
    await again.load();
    const waiting = (again.get(id).candidates ?? []).find((c: any) => hex(c.groupKey) === hex(ask.groupKey));
    expect(waiting?.heldGeneration, 'kept across the reload').toBe(0);
    await again.admit(id, [waiting]);
    expect(again.get(id).members.some((m: any) => hex(m.groupKey) === hex(ask.groupKey)), 'MEASURED rounds 221–225: let in behind the room key').toBe(false);
    expect(again.accessOwed().find((o: any) => o.groupKeyHex === hex(ask.groupKey))).toMatchObject({ reinvite: true });
  });

  it('GR-R225-02: the owner key change sealed by a build before is taken by a device not on its list — a co-admin one waits', () => {
    const source = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(source).toContain("      if (shape?.legacy && offListOwn && !byOwner) return { state: 'wait', leftOut: true };");
    expect(source).toContain("    if (verdict.legacy && offListOwn && !byOwner) return { state: 'wait', leftOut: true };");
  });

  async function roomOfThreeAdmins(rosterRows: any[], { members = [] as any[] } = {}) {
    const owner = identityFor(0xf1);
    const inviter = identityFor(0xf2);
    const second = identityFor(0xf3);
    const [v1, v2] = [identityFor(0xf4), identityFor(0xf5)];
    const ownerDevice = runtimeFor(owner);
    const { runtime: ownerSide } = ownerDevice;
    const record = await legacyRoom(ownerDevice, owner, 'three admins');
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const [ownerKey, inviterKey, secondKey, v1Key, v2Key] = [record.self!, await keyOf(inviter), await keyOf(second), await keyOf(v1), await keyOf(v2)];
    const day = Math.floor(CLOCK / 86_400);
    const at = (s: number) => CLOCK - 1_000 + s;
    const rowOf = (sender: Uint8Array, kind: number, payload: any, seq: number, s: number, generation = 0) => ({
      address: rosterLaneOf(sender), epoch: day, generation, seq, parts: 1, kind, roster: true, senderGroupKey: sender, sentAt: at(s), createdAt: at(s), payload: { ...payload, sentAt: at(s) },
    });
    const seal = (who: any, key: Uint8Array) => ({ groupKey: key, x25519PublicKey: who.x25519PublicKey, mlKem768PublicKey: who.mlKem768PublicKey });
    const seated = [memberEntry(owner, ownerKey), memberEntry(inviter, inviterKey), memberEntry(second, secondKey), memberEntry(v1, v1Key), memberEntry(v2, v2Key)];
    rosterRows.push(rowOf(ownerKey, GROUP_KIND.ROSTER, decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({
      members: [...seated, ...(await Promise.all(members.map(async (who: any) => memberEntry(who, await keyOf(who)))))],
      admins: [ownerKey, inviterKey, secondKey], owner: ownerKey, name: 'three admins', sentAt: at(1),
      ownerSeal: { w: ownerSide.get(id).ownerSeal.w, s: ownerSide.get(id).ownerSeal.s },
    })), 50, 1));
    const card = (moment: number, extra: any = {}) => ({ ...ownerSide.secretFor(id), inviter: hex(inviterKey), snapshot: { epoch: day, generation: 0, admin: hex(ownerKey), seq: 50, parts: 1 }, at: moment, ...extra });
    const lane = () => rosterLane(rosterRows, { readSnapshot: async ({ pointer }: any) => (Number(pointer.seq) === 50 ? rosterRows[0] : null) });
    const admitOf = (sender: Uint8Array, who: any, whoKey: Uint8Array, seq: number, s: number, asked = 0) => rowOf(sender, GROUP_KIND.ADMIT,
      decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(who, whoKey)], sentAt: at(s), ...(asked > 0 ? { asked: [at(asked)] } : {}) })), seq, s);
    const change = async (sender: Uint8Array, victim: Uint8Array, newKey: Uint8Array, to: any[], seq: number, s: number) => rowOf(sender, GROUP_KIND.REMOVE, {
      groupKey: victim, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey, members: to.map(([who, key]: any) => seal(who, key)) }),
    }, seq, s);
    return { owner, inviter, second, v1, v2, ownerSide, record, id, day, keyOf, ownerKey, inviterKey, secondKey, v1Key, v2Key, at, rowOf, seal, card, lane, admitOf, change };
  }

  it('GR-R226-01: a person a second admin let in is let in on its own device — whoever of the admins wrote the admission — and that admin key change is taken; two apps of the wallet alike', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xf6);
    const newcomerKey = await room.keyOf(newcomer);
    rosterRows.push(room.admitOf(room.secondKey, newcomer, newcomerKey, 1, 10));
    const next = bytes(0x61);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, next,
      [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v1, room.v1Key], [newcomer, newcomerKey]], 2, 11));
    for (const moment of [CLOCK - 2_000, CLOCK - 1_500]) {
      const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
      await side.adopt(room.card(moment), { from: room.inviter.wallet });
      await side.sync();
      expect(side.get(room.id).letIn, 'MEASURED rounds 226–227: let in by the inviter, the owner or an admin this app answered — the other app held off').toBe(true);
      expect(hex(currentGroupEpoch(side.get(room.id)).key), 'on that admin key change, at once').toBe(hex(next));
      expect(side.get(room.id).keyLeftOut ?? null).toBeNull();
    }
  });

  it('GR-R226-02: no fresh invite under the admin own key change before a pass judged it — the answer waits, and the card then carries the judged key', async () => {
    const admin = identityFor(0xf7);
    const store = createMemoryGroupRecordStore();
    const { runtime } = runtimeFor(admin, { store, lane: rosterLane([]) });
    const record = await runtime.create({ name: 'a claim and an answer' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const victim = identityFor(0xf8);
    await runtime.admit(id, [memberEntry(victim, await keyOf(victim))]);
    const guest = identityFor(0xf9);
    const card = runtime.secretFor(id);
    await runtime.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: card.generation, epoch: card.epoch });
    const { runtime: side } = runtimeFor(guest);
    await side.adopt(card, { from: admin.wallet });
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, await keyOf(victim), { cutReading: true });
    expect(currentGroupEpoch(runtime.get(id)).speculative).toBe(true);
    await runtime.noteCandidate(id, parseGroupJoinToken(side.joinTokenFor(id))!);
    expect(runtime.accessOwed().filter((o: any) => o.reinvite), 'MEASURED round 226: the card carried the claim key — refused and made again, the person let in on a key nobody else held').toEqual([]);
    const waiting = runtime.get(id).candidates.find((c: any) => c.wallet === guest.wallet);
    expect(waiting, 'the answer waits').toBeTruthy();
    await expect(runtime.admit(id, [waiting])).rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await chainShows({ runtime, store }, id);
    await runtime.admit(id, [waiting]);
    expect(runtime.accessOwed().filter((o: any) => o.reinvite).map((o: any) => o.wallet)).toEqual([guest.wallet]);
    const fresh = runtime.secretFor(id, { for: hex(await keyOf(guest)) });
    expect(fresh.generation).toBe(1);
    expect(fresh.key).toBe(hex(currentGroupEpoch(runtime.get(id)).key));
    expect(runtime.get(id).pendingInvites.find((i: any) => i.wallet === guest.wallet)).toMatchObject({ generation: 1, re: true });
    const owedCard = runtime.secretFor(id, { for: hex(await keyOf(guest)), chainAfter: 0 });
    expect((owedCard.chain ?? []).map((link: any) => link.generation)).toEqual([1]);
    expect(runtime.accessOwed().find((o: any) => o.wallet === guest.wallet), 'the chain from the invite this admin sent, not the answer').toMatchObject({ reinvite: true, chainAfter: 0 });
    expect(runtime.secretFor(id, { for: hex(await keyOf(guest)) }).chain ?? null, 'a fresh invite of no generation said carries none').toBeNull();
  });

  it('GR-R226-03: an answer is let in only on the admin own key — another key of the same number, or a later number, is sent a fresh invite', async () => {
    const admin = identityFor(0xfa);
    const { runtime } = runtimeFor(admin, { lane: rosterLane([]) });
    const record = await runtime.create({ name: 'the key itself' });
    const id = hex(record.groupId);
    const card = runtime.secretFor(id);
    const answerOf = async (who: any, secret: any) => {
      await runtime.noteInvite(id, { wallet: who.wallet, keyId: who.keyId, name: who.name, generation: card.generation, epoch: card.epoch });
      const { runtime: side } = runtimeFor(who);
      await side.adopt(secret, { from: admin.wallet });
      return { side, token: parseGroupJoinToken(side.joinTokenFor(id))! };
    };
    const [forged, far, honest] = [identityFor(0xfb), identityFor(0xfc), identityFor(0xfd)];
    const a = await answerOf(forged, { ...card, key: 'ab'.repeat(32), rosterKey: 'cd'.repeat(32), at: CLOCK - 100 });
    const b = await answerOf(far, { ...card, key: 'ab'.repeat(32), rosterKey: 'cd'.repeat(32), generation: 999 });
    const c = await answerOf(honest, card);
    expect(a.token.heldGeneration).toBe(0);
    expect(a.token.heldKey).not.toBe(c.token.heldKey);
    expect(b.token.heldGeneration).toBe(999);
    for (const { token } of [a, b, c]) await runtime.noteCandidate(id, token);
    const seated = (who: any) => runtime.get(id).members.some((m: any) => m.wallet === who.wallet);
    expect(seated(forged), 'MEASURED round 226: the generation alone matched — let in on a key nobody else held').toBe(false);
    expect(seated(far), 'MEASURED round 226: a later number was taken for the room key — let in, deaf').toBe(false);
    expect(seated(honest)).toBe(true);
    expect(runtime.accessOwed().filter((o: any) => o.reinvite).map((o: any) => o.wallet).sort()).toEqual([forged.wallet, far.wallet].sort());
    const fresh = parseGroupInviteToken(encodeGroupInviteToken(runtime.secretFor(id, { for: hex(a.token.groupKey) })))!;
    await a.side.adopt(fresh, { from: admin.wallet });
    const again = parseGroupJoinToken(a.side.joinTokenFor(id))!;
    expect(again.heldKey, 'the room key now').toBe(c.token.heldKey);
    await runtime.noteCandidate(id, again);
    expect(seated(forged)).toBe(true);
    const ahead = identityFor(0xfe);
    const d = await answerOf(ahead, { ...card, key: 'ab'.repeat(32), rosterKey: 'cd'.repeat(32), generation: 5 });
    const { heldKey: _print, ...unprinted } = d.token as any;
    await runtime.noteCandidate(id, unprinted);
    expect(seated(ahead), 'MEASURED round 226: a later number was taken for the room key').toBe(false);
    const asker = identityFor(0xef);
    const { runtime: askerSide } = runtimeFor(asker);
    await askerSide.adopt({ ...card, key: 'ab'.repeat(32), rosterKey: 'ef'.repeat(32) }, { from: admin.wallet });
    await runtime.noteCandidate(id, parseGroupJoinToken(askerSide.joinTokenFor(id))!);
    const row = runtime.get(id).candidates.find((x: any) => x.wallet === asker.wallet);
    expect(row.heldKey).toMatch(/^[0-9a-f]{32}$/);
    await runtime.admit(id, [row]);
    expect(seated(asker)).toBe(false);
  });

  it('GR-R226-04: an answer parked behind keeps the fresh invite its admission sent — no second card, and the answer to it is let in; a waiting row says the newest answer key', async () => {
    const admin = identityFor(0xe1);
    let clock = CLOCK;
    const store = createMemoryGroupRecordStore();
    const { runtime } = runtimeFor(admin, { store, lane: rosterLane([]), now: () => clock });
    const record = await runtime.create({ name: 'a parked answer' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const victim = identityFor(0xe2);
    await runtime.admit(id, [memberEntry(victim, await keyOf(victim))]);
    const guest = identityFor(0xe3);
    const card = runtime.secretFor(id);
    await runtime.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: card.generation, epoch: card.epoch });
    const { runtime: side } = runtimeFor(guest, { now: () => clock });
    await side.adopt(card, { from: admin.wallet });
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, await keyOf(victim), { cutReading: true });
    await chainShows({ runtime, store }, id);
    await store.put(id, serializeGroupRecord({ ...runtime.get(id), rosterCursor: Math.floor(clock / 86_400) - 1 }));
    await runtime.load();
    await runtime.noteCandidate(id, parseGroupJoinToken(side.joinTokenFor(id))!);
    expect(runtime.get(id).candidates.some((c: any) => c.wallet === guest.wallet), 'parked').toBe(true);
    await runtime.sync();
    expect(runtime.accessOwed().filter((o: any) => o.reinvite).map((o: any) => o.wallet)).toEqual([guest.wallet]);
    expect(runtime.get(id).pendingInvites.find((i: any) => i.wallet === guest.wallet), 'MEASURED round 226: cleared at once — the answer to it waited for a press').toMatchObject({ generation: 1, re: true });
    await runtime.noteAccessSent(id, await keyOf(guest));
    await runtime.sync();
    await runtime.admit(id, [runtime.get(id).candidates.find((c: any) => c.wallet === guest.wallet)]);
    expect(runtime.accessOwed().filter((o: any) => o.wallet === guest.wallet), 'MEASURED round 226: every pass and every press sent another card').toEqual([]);
    clock += 60;
    await side.adopt(parseGroupInviteToken(encodeGroupInviteToken(runtime.secretFor(id, { for: hex(await keyOf(guest)) })))!, { from: admin.wallet });
    expect(currentGroupEpoch(side.get(id)).generation).toBe(1);
    await runtime.noteCandidate(id, parseGroupJoinToken(side.joinTokenFor(id))!);
    expect(runtime.get(id).members.some((m: any) => m.wallet === guest.wallet)).toBe(true);
    expect(runtime.get(id).candidates.some((c: any) => c.wallet === guest.wallet)).toBe(false);
    const asker = identityFor(0xe4);
    const { runtime: askerSide } = runtimeFor(asker, { now: () => clock });
    await askerSide.adopt({ ...runtime.secretFor(id), generation: 0, rosterKey: 'cd'.repeat(32), at: clock - 100 }, { from: admin.wallet });
    await runtime.noteCandidate(id, { ...parseGroupJoinToken(askerSide.joinTokenFor(id))!, tokenAt: clock - 50 });
    expect(runtime.get(id).candidates.find((c: any) => c.wallet === asker.wallet).heldGeneration).toBe(0);
    await askerSide.adopt(runtime.secretFor(id), { from: admin.wallet, replacePending: true });
    await runtime.noteCandidate(id, { ...parseGroupJoinToken(askerSide.joinTokenFor(id))!, tokenAt: clock - 10 });
    const row = runtime.get(id).candidates.find((c: any) => c.wallet === asker.wallet);
    expect(row.heldGeneration, 'MEASURED round 226: the row kept the first answer for good').toBe(1);
    await runtime.admit(id, [row]);
    expect(runtime.get(id).members.some((m: any) => m.wallet === asker.wallet)).toBe(true);
  });

  it('GR-R226-05: a room not let into yet is not backed up — once let in, it is', async () => {
    const admin = identityFor(0xe9);
    const { runtime } = runtimeFor(admin);
    const record = await runtime.create({ name: 'not backed up yet' });
    const id = hex(record.groupId);
    const { runtime: side } = runtimeFor(identityFor(0xea));
    await side.adopt(runtime.secretFor(id), { from: admin.wallet });
    expect(typeof side.get(id).invitedBy).toBe('string');
    expect(groupRecoveryEntry(side.get(id)), 'MEASURED round 226: planted on the other app as let in, it took no fresh invite and was handed no key').toBeNull();
    expect(groupRecoveryEntry({ ...side.get(id), letIn: true })).not.toBeNull();
    expect(groupRecoveryEntry(record)).not.toBeNull();
  });

  it('GR-R226-06: a member other device is let in by the snapshot its card points at, or by any admin admission — not by one written late', async () => {
    const member = identityFor(0xeb);
    {
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows, { members: [member] });
      const memberKey = await room.keyOf(member);
      const next = bytes(0x62);
      rosterRows.push(await room.change(room.secondKey, room.v2Key, next,
        [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v1, room.v1Key], [member, memberKey]], 2, 11));
      const { runtime: other } = runtimeFor(member, { lane: room.lane() });
      await other.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
      await other.sync();
      expect(other.get(room.id).letIn, 'MEASURED round 226: seated by the card snapshot, never let in — off at the next change of another admin').toBe(true);
      expect(hex(currentGroupEpoch(other.get(room.id)).key)).toBe(hex(next));
    }
    {
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows);
      const memberKey = await room.keyOf(member);
      rosterRows.push(room.admitOf(room.secondKey, member, memberKey, 1, 5));
      for (const moment of [CLOCK, CLOCK - 2_000]) {
        const { runtime: side } = runtimeFor(member, { lane: room.lane() });
        await side.adopt(room.card(moment), { from: room.inviter.wallet });
        await side.sync();
        expect(side.get(room.id).letIn, `a card at ${moment - CLOCK}`).toBe(true);
      }
    }
    {
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows);
      const memberKey = await room.keyOf(member);
      rosterRows.push(await room.change(room.ownerKey, room.v1Key, bytes(0x6a), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key]], 51, 4));
      rosterRows.push(room.admitOf(room.secondKey, member, memberKey, 1, 5));
      const { runtime: side } = runtimeFor(member, { lane: room.lane() });
      await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
      await side.sync();
      expect(side.get(room.id).letIn ?? false).toBe(false);
    }
  });

  it('GR-R226-07: let in and a key change nobody takes read in one pass — the change is judged as by a member, refused, and nobody is told anything', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xec);
    const newcomerKey = await room.keyOf(newcomer);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x63),
      [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey]], 1, 5));
    rosterRows.push(room.admitOf(room.inviterKey, newcomer, newcomerKey, 1, 10));
    const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
    await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    await side.sync();
    expect(side.get(room.id).letIn).toBe(true);
    expect(currentGroupEpoch(side.get(room.id)).generation).toBe(0);
    expect(side.get(room.id).keyLeftOut ?? null, 'MEASURED round 226: told for weeks that a key had not reached it, on the room key').toBeNull();
  });

  it('GR-R226-08: an admission taken back goes back on the list with the generation it was written in — none for a person whose key was still owed', () => {
    const source = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(source).toContain("const owedStill = (start.accessOwed ?? []).some((o) => String(o.groupKey ?? '').toLowerCase() === String(member?.groupKey ?? '').toLowerCase() && o.reinvite !== true);");
    expect(source, 'MEASURED round 228: the admitter day print aged out of its window, and a link asker was let in holding no room')
      .toContain('current = noteGroupCandidateHeld(current, unhexBytes(String(member.groupKey)), { heldGeneration: owedStill ? null : Number(entry.generation ?? 0) });');
    expect(source).toContain('const held = owedStill ? {} : { hg: Number(entry.generation ?? 0) };');
    const print = 'ab'.repeat(16);
    expect(parseGroupCandidate({ groupKey: 'aa'.repeat(32), at: 1, hg: 3, hk: print, he: 7, uj: ['0123456789abcdef'] })).toMatchObject({ heldGeneration: 3, heldKey: print, heldEpoch: 7, unjudged: ['0123456789abcdef'] });
    expect(serializeGroupCandidate({ groupKey: bytes(0xaa), at: 1, heldGeneration: 3, heldKey: print, heldEpoch: 7, unjudged: ['0123456789abcdef'] })).toMatchObject({ hg: 3, hk: print, he: 7, uj: ['0123456789abcdef'] });
    expect(parseGroupCandidate({ groupKey: 'aa'.repeat(32), at: 1, hk: print }).heldKey, 'a print with no day is none').toBeUndefined();
  });

  it('GR-R226-09: a seat counts when it is not late — an admission or a kept roster, neither refused nor late, whoever of the admins wrote it; the prints are the keys own', () => {
    const self = 'ab'.repeat(32);
    const stamp = [CLOCK, 0, '', 0];
    const roster = (extra: any) => ({ k: 'r1', sender: 'cd'.repeat(32), kind: GROUP_KIND.ROSTER, generation: 0, stamp, payload: { members: [{ groupKey: { $h: self } }] }, ...extra });
    const never = () => false;
    expect(groupSeatedInTime({ controlRows: [roster({})] }, self, never), 'a roster after the base seats nobody — an admission or the base lets in [R5.2, round 302 — G1-358]').toBe(false);
    expect(groupSeatedInTime({ controlRows: [roster({ late: true })] }, self, never)).toBe(false);
    expect(groupSeatedInTime({ controlRows: [roster({ ok: false })] }, self, never)).toBe(false);
    expect(groupSeatedInTime({ controlRows: [roster({})] }, self, () => true), 'late in its generation').toBe(false);
    const admission = { kind: GROUP_KIND.ADMIT, sender: 'ef'.repeat(32), generation: 0, stamp, members: [{ groupKey: self }] };
    expect(groupSeatedInTime({ controlLog: [admission] }, self, never), 'any admin').toBe(true);
    expect(groupSeatedInTime({ controlLog: [admission] }, self, (g: number) => g === 0)).toBe(false);
    expect(groupSeatedInTime({ controlLog: [admission] }, 'cd'.repeat(32), never)).toBe(false);
    const groupId = bytes(0x11);
    const print = groupKeyPrint(groupId, 1, bytes(0x22));
    expect(print).toMatch(/^[0-9a-f]{32}$/);
    expect(groupKeyPrint(groupId, 2, bytes(0x22))).not.toBe(print);
    expect(groupKeyPrint(groupId, 1, null)).toBeNull();
    const day = groupDayPrint(groupId, 1, bytes(0x22), 100, bytes(0x33));
    expect(day).toMatch(/^[0-9a-f]{32}$/);
    expect(groupDayPrint(groupId, 1, bytes(0x22), 100, bytes(0x34)), 'MEASURED round 227: another day key, the same print').not.toBe(day);
    expect(groupDayPrint(groupId, 1, bytes(0x22), 101, bytes(0x33))).not.toBe(day);
    expect(groupDayPrint(groupId, 1, bytes(0x23), 100, bytes(0x33))).not.toBe(day);
    expect(groupDayPrint(groupId, 2, bytes(0x22), 100, bytes(0x33))).not.toBe(day);
    expect(groupDayPrint(groupId, 1, bytes(0x22), 100, null)).toBeNull();
  });

  it('GR-R227-01: a card of the room roster key and another day key gives an answer the admin does not let in — a fresh invite, then the room key', async () => {
    const admin = identityFor(0xd1);
    const { runtime } = runtimeFor(admin, { lane: rosterLane([]) });
    const record = await runtime.create({ name: 'the day key itself' });
    const id = hex(record.groupId);
    const card = runtime.secretFor(id);
    const guest = identityFor(0xd2);
    await runtime.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: card.generation, epoch: card.epoch });
    const { runtime: side } = runtimeFor(guest);
    await side.adopt({ ...card, key: 'ab'.repeat(32), at: CLOCK - 100 }, { from: admin.wallet });
    const answer = parseGroupJoinToken(side.joinTokenFor(id))!;
    expect(answer).toMatchObject({ heldGeneration: 0, heldEpoch: card.epoch });
    await runtime.noteCandidate(id, answer);
    expect(runtime.get(id).members.some((m: any) => m.wallet === guest.wallet), 'MEASURED round 227: let in on the roster key print — deaf, silent, until the next key change').toBe(false);
    expect(runtime.accessOwed().filter((o: any) => o.reinvite).map((o: any) => o.wallet)).toEqual([guest.wallet]);
    await side.adopt(parseGroupInviteToken(encodeGroupInviteToken(runtime.secretFor(id, { for: hex(answer.groupKey) })))!, { from: admin.wallet });
    await runtime.noteCandidate(id, parseGroupJoinToken(side.joinTokenFor(id))!);
    expect(runtime.get(id).members.some((m: any) => m.wallet === guest.wallet)).toBe(true);
    expect(hex(currentGroupEpoch(side.get(id)).key)).toBe(card.key);
  });

  it('GR-R227-02: an admission written late — after a change of the next generation — lets nobody in, and a later change sealed to the device is not taken; the inviter fresh invite brings it onto the room key', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xf7);
    const newcomerKey = await room.keyOf(newcomer);
    const roomKey = bytes(0x64);
    rosterRows.push(await room.change(room.ownerKey, room.v1Key, roomKey, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key]], 51, 5));
    rosterRows.push(room.admitOf(room.secondKey, newcomer, newcomerKey, 1, 10));
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x65), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [newcomer, newcomerKey]], 2, 11));
    const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
    await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    await side.sync();
    expect(side.get(room.id).letIn ?? false, 'MEASURED round 227: let in by the late admission, it took the fork and stayed there, listed nowhere').toBe(false);
    expect(currentGroupEpoch(side.get(room.id)).generation, 'the fork not taken').toBe(0);
    const rosterKey = await groupRosterKey({ key: roomKey, groupId: room.record.groupId, generation: 1 });
    await side.adopt(room.card(CLOCK, { generation: 1, epoch: room.day, key: hex(roomKey), rosterKey: hex(rosterKey), snapshot: null, for: hex(newcomerKey) }), { from: room.inviter.wallet });
    expect(hex(currentGroupEpoch(side.get(room.id)).key)).toBe(hex(roomKey));
  });

  it('GR-R227-03: a newcomer whose admission was lost takes its admitter key change sealed to it — the earliest of its generation — and waits for an admission, not the roster that change wrote', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xf8);
    const newcomerKey = await room.keyOf(newcomer);
    const next = bytes(0x66);
    rosterRows.push(await room.change(room.inviterKey, room.v1Key, next,
      [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key], [newcomer, newcomerKey]], 1, 10));
    rosterRows.push(room.rowOf(room.inviterKey, GROUP_KIND.ROSTER, decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({
      members: [memberEntry(room.owner, room.ownerKey), memberEntry(room.inviter, room.inviterKey), memberEntry(room.second, room.secondKey), memberEntry(room.v2, room.v2Key), memberEntry(newcomer, newcomerKey)],
      admins: [room.ownerKey, room.inviterKey, room.secondKey], owner: room.ownerKey, name: 'three admins', sentAt: room.at(12),
    })), 1, 12, 1));
    const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
    await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    await side.sync();
    expect(hex(currentGroupEpoch(side.get(room.id)).key), 'MEASURED round 227: no key change before it was let in — listed everywhere, the old key, silent').toBe(hex(next));
    expect(side.get(room.id).letIn ?? false, 'not let in by a roster').toBe(false);
  });

  it('GR-R227-04: another admin key of a later generation is taken by a device not let in as it checks against the earliest change waiting — a forged key, or a later rival, is not', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xf9);
    const newcomerKey = await room.keyOf(newcomer);
    const roomKey = bytes(0x67);
    rosterRows.push(await room.change(room.ownerKey, room.v1Key, roomKey, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key]], 51, 5));
    const rival = bytes(0x68);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, rival, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [newcomer, newcomerKey]], 2, 11));
    const keyed = async (key: Uint8Array, extra: any = {}) => room.card(CLOCK, {
      generation: 1, epoch: room.day, key: hex(key), rosterKey: hex(await groupRosterKey({ key, groupId: room.record.groupId, generation: 1 })), snapshot: null,
      inviter: hex(room.secondKey), for: hex(newcomerKey), chain: [{ generation: 1, key: hex(key), epoch: room.day }], ...extra,
    });
    const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
    await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    await side.sync();
    expect(currentGroupEpoch(side.get(room.id)).generation).toBe(0);
    expect(currentGroupEpoch(await side.adopt(await keyed(rival), { from: room.second.wallet })).generation, 'a later rival').toBe(0);
    expect(currentGroupEpoch(await side.adopt(await keyed(bytes(0x69)), { from: room.second.wallet })).generation, 'a forged key').toBe(0);
    expect(currentGroupEpoch(await side.adopt(await keyed(roomKey), { from: room.v2.wallet })).generation, 'a member').toBe(0);
    expect(hex(currentGroupEpoch(await side.adopt(await keyed(roomKey), { from: room.second.wallet })).key), 'MEASURED round 227: refused whole — the second admin route held the person off the room').toBe(hex(roomKey));
    const { runtime: older } = runtimeFor(newcomer, { lane: room.lane() });
    await older.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    await older.sync();
    const handed = await keyed(roomKey, { admitted: true, at: 0, for: null, chain: [] });
    expect(hex(currentGroupEpoch(await older.adopt(handed, { from: room.second.wallet })).key), 'MEASURED round 227: let in behind by a build before, listed and deaf').toBe(hex(roomKey));
  });

  it('GR-R227-05: a key another admin handed over, taken only once a pass has read its change, is answered — the app is told whose conversation', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xfa);
    const newcomerKey = await room.keyOf(newcomer);
    const roomKey = bytes(0x6b);
    rosterRows.push(await room.change(room.ownerKey, room.v1Key, roomKey, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key]], 51, 5));
    const taken: any[] = [];
    const { runtime: side } = runtimeFor(newcomer, { lane: room.lane(), onKeyTaken: (event: any) => { taken.push(event); } });
    await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    const card = room.card(CLOCK, {
      generation: 1, epoch: room.day, key: hex(roomKey), rosterKey: hex(await groupRosterKey({ key: roomKey, groupId: room.record.groupId, generation: 1 })), snapshot: null,
      inviter: hex(room.secondKey), for: hex(newcomerKey), chain: [{ generation: 1, key: hex(roomKey), epoch: room.day }],
    });
    await side.adopt(card, { from: room.second.wallet });
    expect(currentGroupEpoch(side.get(room.id)).generation).toBe(0);
    await side.sync();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hex(currentGroupEpoch(side.get(room.id)).key)).toBe(hex(roomKey));
    expect(taken, 'MEASURED round 227: taken after the pass, and never answered').toEqual([{ groupId: room.id, from: room.second.wallet }]);
  });

  it('GR-R227-06: a request through the room link from a person whose invite waits is let in and handed the key — it holds no room', async () => {
    const admin = identityFor(0xda);
    const { runtime } = runtimeFor(admin, { lane: rosterLane([]) });
    const record = await runtime.create({ name: 'a link and an invite' });
    const id = hex(record.groupId);
    const asker = identityFor(0xdb);
    const card = runtime.secretFor(id);
    await runtime.noteInvite(id, { wallet: asker.wallet, keyId: asker.keyId, name: asker.name, generation: card.generation, epoch: card.epoch });
    await runtime.noteCandidate(id, await signedAsk(asker, record.groupId));
    expect(runtime.get(id).members.some((m: any) => m.wallet === asker.wallet)).toBe(true);
    expect(runtime.accessOwed().find((o: any) => o.wallet === asker.wallet), 'MEASURED round 227 (and 1.5.28): let in by the invite and handed nothing — listed, holding no room').toMatchObject({ member: true });
  });

  it('GR-R227-07: the owner card, pressed, replaces a room let in on another key of its day — not a co-admin card, nor the same card again', async () => {
    const rosterRows: any[] = [];
    const member = identityFor(0xdc);
    const room = await roomOfThreeAdmins(rosterRows, { members: [member] });
    const { runtime: other } = runtimeFor(member, { lane: room.lane() });
    await other.adopt(room.card(CLOCK - 500, { key: 'ab'.repeat(32) }), { from: room.inviter.wallet });
    await other.sync();
    expect(other.get(room.id).letIn).toBe(true);
    const deaf = other.get(room.id);
    expect(await other.adopt(room.card(CLOCK), { from: room.second.wallet, replacePending: true }), 'a co-admin card pressed').toBe(deaf);
    const owners = { ...room.ownerSide.secretFor(room.id), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 }, at: CLOCK };
    const healed = await other.adopt(owners, { from: room.owner.wallet, replacePending: true });
    expect(hex(currentGroupEpoch(healed).key), 'MEASURED round 227: let in deaf, and the owner invite could not replace it').toBe(owners.key);
    notReplaced(await other.adopt(owners, { from: room.owner.wallet, replacePending: true }), healed, 'the same card again');
  });

  it('GR-R228-01: a key change its inviter names refused holds nobody let in after it — and the room next change, sealed to the device, is taken', async () => {
    const make = async (named: boolean) => {
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows);
      const newcomer = identityFor(0xc4);
      const newcomerKey = await room.keyOf(newcomer);
      rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x70), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key]], 2, 5));
      const junk = groupRowDigest(`0.${room.day}.${hex(room.secondKey)}.2.${GROUP_KIND.REMOVE}`);
      rosterRows.push(room.admitOf(room.inviterKey, newcomer, newcomerKey, 1, 10));
      const next = bytes(0x71);
      rosterRows.push(await room.change(room.ownerKey, room.v1Key, next, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key], [newcomer, newcomerKey]], 51, 12));
      const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
      await side.adopt(room.card(CLOCK - 2_000, named ? { refused: [junk] } : {}), { from: room.inviter.wallet });
      await side.sync();
      return { side, room, next };
    };
    const told = await make(true);
    expect(told.side.get(told.room.id).letIn, 'MEASURED round 228: one refused change held every newcomer after it, and dropped it at the room next change').toBe(true);
    expect(hex(currentGroupEpoch(told.side.get(told.room.id)).key)).toBe(hex(told.next));
    expect(told.side.get(told.room.id).keyLeftOut ?? null).toBeNull();
    const untold = await make(false);
    expect(untold.side.get(untold.room.id).letIn ?? false, 'nobody it trusts named it refused: not let in').toBe(false);
    expect(untold.side.get(untold.room.id).keyLeftOut, 'told at the room change it skips, by that change writer').toMatchObject({ by: hex(untold.room.ownerKey), generation: 1 });
    const junk = groupRowDigest(`0.${untold.room.day}.${hex(untold.room.secondKey)}.2.${GROUP_KIND.REMOVE}`);
    expect(parseGroupJoinToken(untold.side.joinTokenFor(untold.room.id))!.unjudged, 'its answer names the change it cannot judge (and the one held behind it)').toContain(junk);
    const held = untold.side.get(untold.room.id);
    const after = await untold.side.adopt(untold.room.card(CLOCK, { refused: [junk] }), { from: untold.room.inviter.wallet });
    expect(after, 'the card taken for its refusals').not.toBe(held);
    expect(after.cardRefused).toEqual([junk]);
    expect(parseGroupJoinToken(untold.side.joinTokenFor(untold.room.id))!.unjudged ?? [], 'its answer names it no more').not.toContain(junk);
    await untold.side.sync();
    expect(untold.side.get(untold.room.id).letIn).toBe(true);
    const { side: other, room } = await make(false);
    const kept = other.get(room.id);
    expect(await other.adopt(room.card(CLOCK, { refused: [junk] }), { from: identityFor(0xcd).wallet })).toBe(kept);
  });

  it('GR-R228-02: an answer naming a change its admin refused is sent a fresh invite naming the refusal — not let in on it', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x72), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey]], 2, 5));
    const junk = groupRowDigest(`0.${room.day}.${hex(room.secondKey)}.2.${GROUP_KIND.REMOVE}`);
    const { runtime: owner } = runtimeFor(room.owner, { lane: room.lane() });
    await owner.adopt({ ...room.ownerSide.secretFor(room.id), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 } });
    await owner.sync();
    const guest = identityFor(0xc5);
    const card = parseGroupInviteToken(encodeGroupInviteToken(owner.secretFor(room.id)))!;
    expect(card.refused, 'the card names the refusal, as sent').toEqual([junk]);
    await owner.noteInvite(room.id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: card.generation, epoch: card.epoch });
    const { runtime: side } = runtimeFor(guest);
    await side.adopt(card, { from: room.owner.wallet });
    const answer = { ...parseGroupJoinToken(side.joinTokenFor(room.id))!, unjudged: [junk] };
    await owner.noteCandidate(room.id, answer);
    expect(owner.get(room.id).members.some((m: any) => m.wallet === guest.wallet), 'MEASURED round 228: let in late, held off the next change').toBe(false);
    expect(owner.accessOwed().find((o: any) => o.wallet === guest.wallet)).toMatchObject({ reinvite: true });
    await owner.noteCandidate(room.id, parseGroupJoinToken(side.joinTokenFor(room.id))!);
    expect(owner.get(room.id).members.some((m: any) => m.wallet === guest.wallet)).toBe(true);
  });

  it('GR-R228-03: a card opens no generation before the person own — the fresh invite from the invite this admin sent, a key handed to a request none', async () => {
    const admin = identityFor(0xc6);
    const store = createMemoryGroupRecordStore();
    const { runtime } = runtimeFor(admin, { store, lane: rosterLane([]) });
    const record = await runtime.create({ name: 'the past stays shut' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const [a, b] = [identityFor(0xc7), identityFor(0xc8)];
    await runtime.admit(id, [memberEntry(a, await keyOf(a)), memberEntry(b, await keyOf(b))]);
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, await keyOf(a), { cutReading: true });
    await chainShows({ runtime, store }, id);
    await runtime.remove(id, await keyOf(b), { cutReading: true });
    await chainShows({ runtime, store }, id);
    expect(currentGroupEpoch(runtime.get(id)).generation).toBe(2);
    const guest = identityFor(0xc9);
    const card = runtime.secretFor(id);
    await runtime.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: card.generation, epoch: card.epoch });
    const { runtime: side } = runtimeFor(guest);
    await side.adopt(card, { from: admin.wallet });
    await runtime.noteCandidate(id, { ...parseGroupJoinToken(side.joinTokenFor(id))!, heldGeneration: 0, heldKey: undefined, heldEpoch: undefined });
    const owed = runtime.accessOwed().find((o: any) => o.wallet === guest.wallet);
    expect(owed, 'MEASURED round 228: the chain from the answer number — eight earlier generations opened').toMatchObject({ reinvite: true, chainAfter: 2 });
    expect(runtime.secretFor(id, { for: owed.groupKeyHex, chainAfter: owed.chainAfter }).chain ?? []).toEqual([]);
    expect(runtime.secretFor(id, { admitted: true }).chain ?? null, 'MEASURED round 228: every generation the giver knew').toBeNull();
    expect((runtime.secretFor(id, { admitted: true, since: currentGroupEpoch(runtime.get(id)).epoch }).chain ?? []).map((l: any) => l.generation)).toEqual([1, 2]);
    expect(runtime.secretFor(id, { admitted: true, since: currentGroupEpoch(runtime.get(id)).epoch + 1 }).chain ?? [], 'none of a day before it').toEqual([]);
  });

  it('GR-R228-04: the owner card older than the days a room keeps, of the room own key, pressed on a room let in, replaces nothing', async () => {
    const rosterRows: any[] = [];
    const member = identityFor(0xca);
    const room = await roomOfThreeAdmins(rosterRows, { members: [member] });
    let clock = CLOCK;
    const { runtime: other } = runtimeFor(member, { lane: room.lane(), now: () => clock });
    await other.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
    await other.sync();
    expect(other.get(room.id).letIn).toBe(true);
    clock += 6 * 86_400;
    await other.sync();
    await other.sync();
    const held = other.get(room.id);
    expect(held.epochs.some((e: any) => e.epoch === room.day), 'the card day has left the window').toBe(false);
    const owners = { ...room.ownerSide.secretFor(room.id), snapshot: null, at: CLOCK };
    expect(await other.adopt(owners, { from: room.owner.wallet, replacePending: true }), 'MEASURED round 228: rebuilt — its invites, requests and writes in flight lost').toBe(held);
  });

  it('GR-R228-05: an admin that left, taking a card back whose snapshot is from before its leave, is not seated nor let in by it — its own leave takes its seat', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    rosterRows.push(room.rowOf(room.secondKey, GROUP_KIND.LEAVE, { groupKey: room.secondKey }, 1, 5));
    const { runtime: back } = runtimeFor(room.second, { lane: room.lane() });
    await back.adopt({ ...room.ownerSide.secretFor(room.id), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 }, at: CLOCK }, { from: room.owner.wallet });
    await back.sync();
    const held = back.get(room.id);
    expect(held.members.some((m: any) => hex(m.groupKey) === hex(room.secondKey)), 'MEASURED round 228: seated and an admin here alone, by the snapshot from before its leave').toBe(false);
    expect(held.letIn ?? false).toBe(false);
    expect(held.leftAt ?? null, 'its leave of a membership before is not its leave of this one').toBeNull();
  });

  it('GR-R228-06: an invite pressed days after it was sent is let in at once — by the print its card noted, or the key walked from the generation first key', async () => {
    const admin = identityFor(0xcb);
    let clock = CLOCK - 5 * 86_400;
    const { runtime } = runtimeFor(admin, { lane: rosterLane([]), now: () => clock, boundary: Math.floor(CLOCK / 86_400) - 10 });
    const record = await runtime.create({ name: 'an invite pressed late' });
    const id = hex(record.groupId);
    const guest = identityFor(0xcc);
    const card = runtime.secretFor(id);
    await runtime.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: card.generation, epoch: card.epoch });
    expect(runtime.get(id).pendingInvites.find((i: any) => i.wallet === guest.wallet).dp, 'the card day print noted').toMatch(/^[0-9a-f]{32}$/);
    const liar = identityFor(0xcf);
    await runtime.noteInvite(id, { wallet: liar.wallet, keyId: liar.keyId, name: liar.name, generation: card.generation, epoch: card.epoch });
    clock = CLOCK;
    await runtime.sync();
    await runtime.sync();
    expect(runtime.get(id).epochs.some((e: any) => e.epoch === card.epoch), 'the card day has left the window').toBe(false);
    const { runtime: side } = runtimeFor(guest);
    await side.adopt(card, { from: admin.wallet });
    await runtime.noteCandidate(id, parseGroupJoinToken(side.joinTokenFor(id))!);
    expect(runtime.get(id).members.some((m: any) => m.wallet === guest.wallet), 'MEASURED round 228: never let in — a fresh invite of the key it held').toBe(true);
    const { runtime: liarSide } = runtimeFor(liar);
    await liarSide.adopt(card, { from: admin.wallet });
    await runtime.noteCandidate(id, { ...parseGroupJoinToken(liarSide.joinTokenFor(id))!, heldKey: 'ab'.repeat(16) });
    expect(runtime.get(id).members.some((m: any) => m.wallet === liar.wallet), 'another key of that day').toBe(false);
    expect(runtime.accessOwed().find((o: any) => o.wallet === liar.wallet)).toMatchObject({ reinvite: true });
    const owedLiar = runtime.accessOwed().find((o: any) => o.wallet === liar.wallet);
    const { runtime: liarAgain } = runtimeFor(liar);
    await liarAgain.adopt(runtime.secretFor(id, { for: owedLiar.groupKeyHex, chainAfter: owedLiar.chainAfter ?? null }), { from: admin.wallet });
    const freshAnswer = parseGroupJoinToken(liarAgain.joinTokenFor(id))!;
    clock += 5 * 86_400;
    await runtime.sync();
    await runtime.sync();
    await runtime.noteCandidate(id, freshAnswer);
    expect(runtime.get(id).members.some((m: any) => m.wallet === liar.wallet), 'the fresh invite day print noted').toBe(true);
  });

  it('GR-R228-07: a key taken after a pass is answered — a change refused is not; a seated device waiting on a change it cannot judge is told', () => {
    const source = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(source, 'MEASURED round 228: a refused change was answered too, paid')
      .toContain('if (after && notLetIn(after) && secret?.admitted !== true && Number(currentGroupEpoch(after)?.generation ?? 0) > Number(currentGroupEpoch(before)?.generation ?? 0)) nudgeKeyTaken(groupIdHex, from);');
    expect(source).toContain('&& (earliestOnly || !(Number(rekey.stamp?.[0] ?? Number.POSITIVE_INFINITY) < Number(groupAdmittedAt(current, current.self) ?? 0)))');
  });

  it('GR-R228-08: an answer of a day the admitter window has left is checked by the key walked from the generation first key it took', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const roomKey = bytes(0x73);
    rosterRows.push(await room.change(room.ownerKey, room.v1Key, roomKey, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key]], 51, 5));
    let clock = CLOCK;
    const { runtime: owner } = runtimeFor(room.owner, { lane: room.lane(), now: () => clock });
    await owner.adopt({ ...room.ownerSide.secretFor(room.id), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 } });
    await owner.sync();
    expect(hex(currentGroupEpoch(owner.get(room.id)).key), 'the room change taken').toBe(hex(roomKey));
    const asker = identityFor(0xce);
    const { runtime: side } = runtimeFor(asker, { now: () => clock });
    const rosterKey = hex(await groupRosterKey({ key: roomKey, groupId: room.record.groupId, generation: 1 }));
    await side.adopt({ ...room.ownerSide.secretFor(room.id), generation: 1, epoch: room.day, key: hex(roomKey), rosterKey, snapshot: null, at: CLOCK }, { from: room.owner.wallet });
    const answer = parseGroupJoinToken(side.joinTokenFor(room.id))!;
    expect(answer.heldEpoch).toBe(room.day);
    clock += 6 * 86_400;
    await owner.sync();
    await owner.sync();
    expect(owner.get(room.id).epochs.some((e: any) => e.epoch === room.day), 'the day has left the window').toBe(false);
    await owner.noteCandidate(room.id, answer);
    const row = owner.get(room.id).candidates.find((c: any) => c.wallet === asker.wallet);
    await owner.admit(room.id, [row]);
    expect(owner.get(room.id).members.some((m: any) => m.wallet === asker.wallet), 'MEASURED round 228: the day left the window, the answer was never let in').toBe(true);
  });

  it('GR-R228-09: a change its trusted sources name refused is refused here, and the notice it set goes — before the room changes again', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xd4);
    const newcomerKey = await room.keyOf(newcomer);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x75), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key]], 2, 5));
    const junk = groupRowDigest(`0.${room.day}.${hex(room.secondKey)}.2.${GROUP_KIND.REMOVE}`);
    rosterRows.push(room.admitOf(room.inviterKey, newcomer, newcomerKey, 1, 10));
    const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
    await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    await side.sync();
    const held = side.get(room.id);
    expect(held.letIn ?? false).toBe(false);
    expect(held.keyLeftOut, 'held on the change, and told').toMatchObject({ generation: 1 });
    await side.adopt(room.card(CLOCK, { refused: [junk] }), { from: room.inviter.wallet });
    await side.sync();
    const after = side.get(room.id);
    expect(after.letIn).toBe(true);
    expect(after.keyLeftOut ?? null, 'the notice the change set goes').toBeNull();
    expect((after.controlRows ?? []).some((s: any) => s.bad === true && groupRowDigest(s.k) === junk), 'refused here').toBe(true);
    expect(currentGroupEpoch(after).generation, 'on the room key').toBe(0);
  });

  it('GR-R228-10: a card names only the refused changes of the generation after its own — one of a generation the room has reached is named no more', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x76), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey]], 2, 5));
    const junk = groupRowDigest(`0.${room.day}.${hex(room.secondKey)}.2.${GROUP_KIND.REMOVE}`);
    const { runtime: owner } = runtimeFor(room.owner, { lane: room.lane() });
    await owner.adopt({ ...room.ownerSide.secretFor(room.id), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 } });
    await owner.sync();
    expect(owner.secretFor(room.id).refused).toEqual([junk]);
    const roomKey = bytes(0x77);
    rosterRows.push(await room.change(room.ownerKey, room.v1Key, roomKey, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key]], 51, 12));
    await owner.sync();
    expect(hex(currentGroupEpoch(owner.get(room.id)).key)).toBe(hex(roomKey));
    expect(owner.secretFor(room.id).refused, 'named no more').toEqual([]);
  });

  it('GR-R228-11: a request keeps on its waiting row the changes its device holds unjudged — noted, and said by its newer answer — and a press checks them', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x78), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey]], 2, 5));
    const junk = groupRowDigest(`0.${room.day}.${hex(room.secondKey)}.2.${GROUP_KIND.REMOVE}`);
    const { runtime: owner } = runtimeFor(room.owner, { lane: room.lane() });
    await owner.adopt({ ...room.ownerSide.secretFor(room.id), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 } });
    await owner.sync();
    const answerOf = async (who: any) => {
      const { runtime: side } = runtimeFor(who);
      await side.adopt(owner.secretFor(room.id), { from: room.owner.wallet });
      return parseGroupJoinToken(side.joinTokenFor(room.id))!;
    };
    const rowOf = (who: any) => owner.get(room.id).candidates.find((c: any) => c.wallet === who.wallet);
    const once = identityFor(0xd5);
    await owner.noteCandidate(room.id, { ...(await answerOf(once)), unjudged: [junk], tokenAt: CLOCK - 100 });
    expect(rowOf(once)?.unjudged, 'noted with the row').toEqual([junk]);
    const twice = identityFor(0xd6);
    const plain = await answerOf(twice);
    await owner.noteCandidate(room.id, { ...plain, tokenAt: CLOCK - 100 });
    expect(rowOf(twice)?.unjudged ?? []).toEqual([]);
    await owner.noteCandidate(room.id, { ...plain, unjudged: [junk], tokenAt: CLOCK - 50 });
    expect(rowOf(twice)?.unjudged, 'its newer answer says it').toEqual([junk]);
    await owner.admit(room.id, [rowOf(once), rowOf(twice)]);
    for (const who of [once, twice]) {
      expect(owner.get(room.id).members.some((m: any) => m.wallet === who.wallet)).toBe(false);
      expect(owner.accessOwed().find((o: any) => o.wallet === who.wallet)).toMatchObject({ reinvite: true });
    }
  });

  it('GR-R229-01: an invite made under this device own key change notes no day print — and a generation dropped takes its first key', async () => {
    const admin = identityFor(0xe1);
    const store = createMemoryGroupRecordStore();
    const { runtime } = runtimeFor(admin, { store, lane: rosterLane([]) });
    const record = await runtime.create({ name: 'a claim and an invite' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const victim = identityFor(0xe2);
    await runtime.admit(id, [memberEntry(victim, await keyOf(victim))]);
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, await keyOf(victim), { cutReading: true });
    const claimed = runtime.get(id);
    expect(currentGroupEpoch(claimed).speculative, 'the claim not shown yet').toBe(true);
    const guest = identityFor(0xe3);
    const card = runtime.secretFor(id);
    await runtime.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: card.generation, epoch: card.epoch });
    expect(runtime.get(id).pendingInvites.find((i: any) => i.wallet === guest.wallet).dp ?? null, 'MEASURED round 229: the claim print let its answer in on a key nobody held').toBeNull();
    expect(claimed.rekeyKeys?.['1'], 'the claim first key noted').toBeTruthy();
    const dropped = dropGroupGeneration(claimed, 1, unhex(claimed.rekeyKeys['1'].key));
    expect(currentGroupEpoch(dropped).generation).toBe(0);
    expect(dropped.rekeyKeys?.['1'] ?? null, 'its first key gone with it').toBeNull();
    await chainShows({ runtime, store }, id);
    const later = identityFor(0xe4);
    const shown = runtime.secretFor(id);
    await runtime.noteInvite(id, { wallet: later.wallet, keyId: later.keyId, name: later.name, generation: shown.generation, epoch: shown.epoch });
    expect(runtime.get(id).pendingInvites.find((i: any) => i.wallet === later.wallet).dp).toMatch(/^[0-9a-f]{32}$/);
  });

  it('GR-R229-02: an admission by its inviter that had read past the changes a newcomer cannot open settles them — all of them, and only its inviter or the owner', async () => {
    const make = async ({ seenTo, by = 'inviter', withSeen = true }: { seenTo: number; by?: 'inviter' | 'second'; withSeen?: boolean }) => {
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows);
      const newcomer = identityFor(0xd7);
      const newcomerKey = await room.keyOf(newcomer);
      for (let i = 1; i <= 9; i += 1) {
        rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x80 + i), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key]], i, 2 + i));
      }
      const writer = by === 'inviter' ? room.inviterKey : room.secondKey;
      const admit = decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(newcomer, newcomerKey)], sentAt: room.at(20),
        ...(withSeen ? { asOf: { [hex(room.secondKey)]: { g: 0, epoch: room.day, seq: seenTo } } } : {}) }));
      rosterRows.push(room.rowOf(writer, GROUP_KIND.ADMIT, admit, by === 'inviter' ? 1 : 10, 20));
      const next = bytes(0x7e);
      rosterRows.push(await room.change(room.ownerKey, room.v1Key, next, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key], [newcomer, newcomerKey]], 51, 30));
      const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
      await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
      await side.sync();
      return { record: side.get(room.id), next };
    };
    const read = await make({ seenTo: 9 });
    expect(read.record.letIn, 'MEASURED round 229: nine refused changes before the invite, a card named eight — dropped at the room next change').toBe(true);
    expect(hex(currentGroupEpoch(read.record).key)).toBe(hex(read.next));
    expect((await make({ seenTo: 8 })).record.letIn ?? false, 'the ninth not read by its writer: it waits').toBe(false);
    expect((await make({ seenTo: 9, withSeen: false })).record.letIn ?? false).toBe(false);
    expect((await make({ seenTo: 9, by: 'second' })).record.letIn ?? false, 'another admin word settles nothing').toBe(false);
  });

  it('GR-R229-03: a change sealed to a device not let in is judged by the device itself — its trusted sources naming it refused change nothing', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xd8);
    const newcomerKey = await room.keyOf(newcomer);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x8a), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key]], 2, 5));
    const junk = groupRowDigest(`0.${room.day}.${hex(room.secondKey)}.2.${GROUP_KIND.REMOVE}`);
    rosterRows.push(room.admitOf(room.inviterKey, newcomer, newcomerKey, 1, 10));
    const next = bytes(0x8b);
    rosterRows.push(await room.change(room.ownerKey, room.v1Key, next, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key], [newcomer, newcomerKey]], 51, 12));
    const roomChange = groupRowDigest(`0.${room.day}.${hex(room.ownerKey)}.51.${GROUP_KIND.REMOVE}`);
    const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
    await side.adopt(room.card(CLOCK - 2_000, { refused: [junk, roomChange] }), { from: room.inviter.wallet });
    await side.sync();
    expect(hex(currentGroupEpoch(side.get(room.id)).key), 'a change it opened and checked is its own to judge').toBe(hex(next));
    expect(side.get(room.id).letIn).toBe(true);
  });

  it('GR-R229-04: a card names the oldest eight changes its sender refused, and an answer the oldest eight it holds unjudged', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const digests: string[] = [];
    for (let i = 1; i <= 9; i += 1) {
      rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x90 + i), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key]], i, 2 + i));
      digests.push(groupRowDigest(`0.${room.day}.${hex(room.secondKey)}.${i}.${GROUP_KIND.REMOVE}`));
    }
    const { runtime: owner } = runtimeFor(room.owner, { lane: room.lane() });
    await owner.adopt({ ...room.ownerSide.secretFor(room.id), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 } });
    await owner.sync();
    expect(owner.secretFor(room.id).refused, 'MEASURED round 229: the newest eight — the earliest, the one an admission is late behind, left out').toEqual(digests.slice(0, 8));
    const newcomer = identityFor(0xd9);
    rosterRows.push(room.admitOf(room.inviterKey, newcomer, await room.keyOf(newcomer), 1, 20));
    const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
    await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    await side.sync();
    expect(parseGroupJoinToken(side.joinTokenFor(room.id))!.unjudged).toEqual(digests.slice(0, 8));
  });

  it('GR-R229-05: the snapshot its card points at, written by its inviter after reading a change the newcomer cannot open, settles it', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xda);
    const newcomerKey = await room.keyOf(newcomer);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x9e), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key]], 2, 5));
    const seats = [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v1, room.v1Key], [room.v2, room.v2Key]].map(([who, key]: any) => memberEntry(who, key));
    const snapshotOf = (seen: number, writer = room.inviterKey) => room.rowOf(writer, GROUP_KIND.ROSTER, decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({
      members: seats, admins: [room.ownerKey, room.inviterKey, room.secondKey], owner: room.ownerKey, name: 'three admins', sentAt: room.at(7),
      asOf: { [hex(room.secondKey)]: { epoch: room.day, seq: seen, g: 0 }, [hex(room.ownerKey)]: { epoch: room.day, seq: 50, g: 0 } },
    })), 60, 7);
    const make = async (seen: number, writer = room.inviterKey) => {
      const rows = [...rosterRows, snapshotOf(seen, writer), room.admitOf(room.inviterKey, newcomer, newcomerKey, 61, 10)];
      const next = bytes(0x9f);
      rows.push(await room.change(room.ownerKey, room.v1Key, next, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key], [newcomer, newcomerKey]], 51, 12));
      const lane = rosterLane(rows, { readSnapshot: async ({ pointer }: any) => rows.find((r: any) => r.kind === GROUP_KIND.ROSTER && Number(r.seq) === Number(pointer.seq)) ?? null });
      const { runtime: side } = runtimeFor(newcomer, { lane });
      await side.adopt(room.card(CLOCK - 2_000, { snapshot: { epoch: room.day, generation: 0, admin: hex(writer), seq: 60, parts: 1 } }), { from: room.inviter.wallet });
      await side.sync();
      return { record: side.get(room.id), next };
    };
    const read = await make(2);
    expect(read.record.letIn, 'the inviter snapshot had read the change: its writer refused it').toBe(true);
    expect(hex(currentGroupEpoch(read.record).key)).toBe(hex(read.next));
    expect((await make(1)).record.letIn ?? false, 'one its writer had not read: it waits').toBe(false);
    expect((await make(2, room.secondKey)).record.letIn ?? false, 'the snapshot of an admin that is neither its inviter nor the owner settles nothing').toBe(false);
  });

  it('GR-R229-06: the owner device seals its own seat; an admission says what its writer had read, priced as sent', async () => {
    const admin = identityFor(0xdb);
    const store = createMemoryGroupRecordStore();
    const { runtime } = runtimeFor(admin, { store, lane: rosterLane([]) });
    const record = await runtime.create({ name: 'sealed' });
    const id = hex(record.groupId);
    expect(record.ownerSeal?.w, 'MEASURED round 229: a co-admin snapshot named the owner wallet, and the door paid it').toBe(admin.wallet);
    expect(verifyGroupOwnerSeal({ groupId: record.groupId, ownerKey: record.self!, wallet: record.ownerSeal.w, signature: unhex(record.ownerSeal.s) })).toBe(true);
    const seen = { [hex(record.self!)]: { epoch: Math.floor(CLOCK / 86_400), seq: 3, g: 0 } };
    await store.put(id, serializeGroupRecord({ ...runtime.get(id), rosterSeen: seen }));
    await runtime.load();
    const guest = identityFor(0xdc);
    const entry = memberEntry(guest, groupMemberPublicKey(await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: record.groupId })));
    const plain = groupCapsulePlan(encodeGroupAdmit({ members: [entry], sentAt: CLOCK }).length);
    const said = groupCapsulePlan(encodeGroupAdmit({ members: [entry], sentAt: CLOCK, asOf: seen }).length);
    expect(runtime.controlPlan(id, GROUP_KIND.ADMIT, { members: [entry] })).toEqual(said);
    expect(said, 'the tail is there to price').not.toEqual(plain);
    expect(readFileSync('web/group-runtime.mjs', 'utf8')).toContain('const payload = encodeGroupAdmit({ members: added, sentAt: now(), asOf: record.rosterSeen ?? {}, asked });');
    expect(readFileSync('web/group-runtime.mjs', 'utf8')).toContain('const asked = added.map((m) => groupCandidateAskedAt(candidates.find((c) => c?.groupKey instanceof Uint8Array && sameKey(c.groupKey, m.groupKey)) ?? null));');
    const asking = { ...entry, at: CLOCK - 60 };
    expect(runtime.controlPlan(id, GROUP_KIND.ADMIT, { members: [asking] })).toEqual(groupCapsulePlan(encodeGroupAdmit({ members: [asking], sentAt: CLOCK, asOf: seen, asked: [CLOCK - 60] }).length));
  });

  it('GR-R230-01: no admission is written while a key change of the next generation read here waits to be judged — what it had read would settle a change its writer never judged', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    let declined = false;
    const lane = rosterLane(rosterRows, {
      readSnapshot: async ({ pointer }: any) => (Number(pointer.seq) === 50 ? rosterRows[0] : null),
      readRoster: async ({ generation, onShardFailed }: any) => {
        if (declined) onShardFailed?.(rosterLaneOf(room.inviterKey), new Error('429'));
        return rosterRows.filter((r) => r.generation === generation);
      },
    });
    const { runtime: owner } = runtimeFor(room.owner, { lane });
    await owner.adopt({ ...room.ownerSide.secretFor(room.id), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 } });
    await owner.sync();
    rosterRows.push(await room.change(room.secondKey, room.v1Key, bytes(0xa1), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key]], 2, 5));
    declined = true;
    await owner.sync();
    expect(currentGroupEpoch(owner.get(room.id)).generation, 'not judged yet').toBe(0);
    const guest = identityFor(0xe5);
    const entry = memberEntry(guest, await room.keyOf(guest));
    await expect(owner.admit(room.id, [entry]), 'MEASURED round 230: its asOf read past a change it never judged, and the newcomer refused the room change on it').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    declined = false;
    await owner.sync();
    expect(currentGroupEpoch(owner.get(room.id)).generation).toBe(1);
    await owner.admit(room.id, [entry]);
    expect(owner.get(room.id).members.some((m: any) => m.wallet === guest.wallet)).toBe(true);
  });

  it('GR-R230-02: a change sealed to a device off its list is one it cannot judge — its trusted sources settle it', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xe6);
    const newcomerKey = await room.keyOf(newcomer);
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0xa2), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key], [newcomer, newcomerKey]], 2, 5));
    const admit = decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(newcomer, newcomerKey)], sentAt: room.at(10), asOf: { [hex(room.secondKey)]: { g: 0, epoch: room.day, seq: 2 } } }));
    rosterRows.push(room.rowOf(room.inviterKey, GROUP_KIND.ADMIT, admit, 1, 10));
    const next = bytes(0xa3);
    rosterRows.push(await room.change(room.ownerKey, room.v1Key, next, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key], [newcomer, newcomerKey]], 51, 12));
    const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
    await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    await side.sync();
    expect(side.get(room.id).letIn, 'MEASURED round 230: an entry it opened off the change list held it, and its inviter word settled nothing').toBe(true);
    expect(hex(currentGroupEpoch(side.get(room.id)).key)).toBe(hex(next));
  });

  it('GR-R230-03: the owner device seals the wallet it runs in and puts it in its own seat — a co-admin snapshot that put its wallet there is overruled', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const seats = [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v1, room.v1Key], [room.v2, room.v2Key]]
      .map(([who, key]: any) => (key === room.ownerKey ? { ...memberEntry(who, key), wallet: room.second.wallet } : memberEntry(who, key)));
    rosterRows.push(room.rowOf(room.secondKey, GROUP_KIND.ROSTER, decodeGroupPayload(GROUP_KIND.ROSTER, encodeGroupRoster({
      members: seats, admins: [room.ownerKey, room.inviterKey, room.secondKey], owner: room.ownerKey, name: 'three admins', sentAt: room.at(7),
      asOf: { [hex(room.ownerKey)]: { epoch: room.day, seq: 50, g: 0 } },
    })), 60, 7));
    const lane = rosterLane(rosterRows, { readSnapshot: async ({ pointer }: any) => rosterRows.find((r: any) => r.kind === GROUP_KIND.ROSTER && Number(r.seq) === Number(pointer.seq)) ?? null });
    const { runtime: second } = runtimeFor(room.owner, { lane });
    await second.adopt({ ...room.card(CLOCK), inviter: hex(room.secondKey), snapshot: { epoch: room.day, generation: 0, admin: hex(room.secondKey), seq: 60, parts: 1 } }, { from: room.second.wallet });
    await second.sync();
    const held = second.get(room.id);
    expect(held.ownerSeal?.w, 'MEASURED round 230: the owner key signed the co-admin wallet, and every device paid it').toBe(room.owner.wallet);
    expect(held.members.find((m: any) => hex(m.groupKey) === hex(held.self)).wallet, 'its own seat names the wallet it runs in').toBe(room.owner.wallet);
  });

  it('GR-R231-01: an answer parked behind a key change waiting to be judged is let in by the pass that judges it — no back-off its own refused tries built', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    let declined = false;
    const lane = rosterLane(rosterRows, {
      readSnapshot: async ({ pointer }: any) => (Number(pointer.seq) === 50 ? rosterRows[0] : null),
      readRoster: async ({ generation, onShardFailed }: any) => {
        if (declined) onShardFailed?.(rosterLaneOf(room.inviterKey), new Error('429'));
        return rosterRows.filter((r) => r.generation === generation);
      },
    });
    const { runtime: owner } = runtimeFor(room.owner, { lane });
    await owner.adopt({ ...room.ownerSide.secretFor(room.id), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 } });
    await owner.sync();
    const guest = identityFor(0xe7);
    const card = owner.secretFor(room.id);
    await owner.noteInvite(room.id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: card.generation, epoch: card.epoch });
    const { runtime: side } = runtimeFor(guest);
    await side.adopt(card, { from: room.owner.wallet });
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0xa4), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key]], 2, 5));
    declined = true;
    await owner.sync();
    await owner.noteCandidate(room.id, parseGroupJoinToken(side.joinTokenFor(room.id))!);
    expect(owner.get(room.id).members.some((m: any) => m.wallet === guest.wallet), 'parked while the change waits').toBe(false);
    await owner.sync();
    await owner.sync();
    declined = false;
    await owner.sync();
    expect(owner.get(room.id).members.some((m: any) => m.wallet === guest.wallet), 'MEASURED round 231: up to an hour of a back-off its refused tries built').toBe(true);
  });

  it('GR-R231-02: a restored admin reading a change off its list that the admission that seated it had read past settles it — and lets people in', async () => {
   for (const by of ['owner', 'inviter'] as const) {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const admin = identityFor(0xe8);
    const adminKey = await room.keyOf(admin);
    const writer = by === 'owner' ? room.ownerKey : room.inviterKey;
    rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0xa5), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key]], 2, 5));
    rosterRows.push(room.rowOf(writer, GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(admin, adminKey)], sentAt: room.at(10),
      asOf: { [hex(room.secondKey)]: { g: 0, epoch: room.day, seq: 2 } } })), by === 'owner' ? 51 : 1, 10));
    rosterRows.push(room.rowOf(room.ownerKey, GROUP_KIND.ADMIN, decodeGroupPayload(GROUP_KIND.ADMIN, encodeGroupAdmins({ admins: [room.ownerKey, room.inviterKey, room.secondKey, adminKey], owner: room.ownerKey, sentAt: room.at(11) })), 52, 11));
    const { runtime: first } = runtimeFor(admin, { lane: room.lane() });
    if (by === 'owner') await first.adopt({ ...room.ownerSide.secretFor(room.id), inviter: hex(room.ownerKey), snapshot: { epoch: room.day, generation: 0, admin: hex(room.ownerKey), seq: 50, parts: 1 }, at: CLOCK - 2_000 }, { from: room.owner.wallet });
    else await first.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
    await first.sync();
    expect(isGroupAdmin(first.get(room.id), adminKey), 'an admin on its first app').toBe(true);
    const { runtime: restored } = runtimeFor(admin, { lane: room.lane() });
    await restored.adopt(groupsRecoverySecret(groupRecoveryEntry(first.get(room.id))!));
    await restored.sync();
    const guest = identityFor(0xe9);
    await restored.admit(room.id, [memberEntry(guest, await room.keyOf(guest))]);
    expect(restored.get(room.id).members.some((m: any) => m.wallet === guest.wallet), `MEASURED rounds 231–232 (${by}): it wrote no admission nor roster until the room next key change`).toBe(true);
   }
  });

  it('GR-R231-03: the owner invites over a snapshot of its own, carrying its seal — another admin snapshot is stale for the owner', async () => {
    const admin = identityFor(0xea);
    const store = createMemoryGroupRecordStore();
    const { runtime } = runtimeFor(admin, { store, lane: rosterLane([]) });
    const record = await runtime.create({ name: 'a handover' });
    const id = hex(record.groupId);
    const head = currentGroupEpoch(runtime.get(id));
    const pointer = (by: Uint8Array, extra: any = {}) => ({ epoch: head.epoch, generation: head.generation, admin: by, seq: 3, parts: 1, ...extra });
    const holding = async (snapshot: any, controlLog: any[] = runtime.get(id).controlLog ?? []) => {
      await store.put(id, serializeGroupRecord({ ...runtime.get(id), snapshot, admitsSinceSnapshot: 0, controlLog }));
      await runtime.load();
      return runtime.snapshotPlan(id);
    };
    expect(await holding(pointer(record.self!, { sealed: true, at: CLOCK - 10 })), 'its own, sealed: fresh').toBeNull();
    expect(await holding(pointer(record.self!, { at: CLOCK - 10 })), 'MEASURED round 232: its own written before its seal — no device had the owner word').not.toBeNull();
    expect(await holding(pointer(bytes(0x42), { sealed: true, at: CLOCK - 10 })), 'MEASURED round 231: after a handover the new owner invited over the old owner snapshot, and no seal of its went out').not.toBeNull();
    const handover = { kind: GROUP_KIND.ADMIN, sender: hex(bytes(0x42)), epoch: head.epoch, seq: 9, generation: head.generation, stamp: [CLOCK - 5, 0, hex(bytes(0x42)), 9], admins: [hex(record.self!)], owner: hex(record.self!) };
    expect(await holding(pointer(record.self!, { sealed: true, at: CLOCK - 10 }), [...(runtime.get(id).controlLog ?? []), handover])).not.toBeNull();
    expect(await holding(pointer(record.self!, { sealed: true, at: CLOCK - 1 }), [...(runtime.get(id).controlLog ?? []), handover]), 'written since: fresh').toBeNull();
  });

  it('GR-R233-01: the owner card carries its seal — a device let in that held no seal knows it for the owner card, and is healed; a card without it heals nothing', async () => {
    const make = async (withSeal: boolean) => {
      const rosterRows: any[] = [];
      const member = identityFor(0xeb);
      const room = await roomOfThreeAdmins(rosterRows, { members: [member] });
      const { ownerSeal: _seal, ...unsealed } = rosterRows[0].payload;
      rosterRows[0] = { ...rosterRows[0], payload: unsealed };
      const { runtime: other } = runtimeFor(member, { lane: room.lane() });
      await other.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
      await other.sync();
      expect(other.get(room.id).letIn).toBe(true);
      expect(groupOwnerWallet(other.get(room.id)), 'no seal held: no owner wallet').toBeNull();
      const card = { ...room.ownerSide.secretFor(room.id), snapshot: null, key: hex(bytes(0x6a)), at: CLOCK };
      const { ownerSeal: _cardSeal, ...bare } = card;
      const after = await other.adopt(withSeal ? card : bare, { from: room.owner.wallet, replacePending: true });
      return { after, room };
    };
    const sealed = await make(true);
    expect(hex(currentGroupEpoch(sealed.after).key), 'MEASURED round 233: the owner card healed no device that held no seal').toBe(hex(bytes(0x6a)));
    const bare = await make(false);
    expect(hex(currentGroupEpoch(bare.after).key), 'a card without the seal is not the owner card').not.toBe(hex(bytes(0x6a)));
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0xec);
    const { runtime: side } = runtimeFor(newcomer);
    await side.adopt(room.card(CLOCK - 500, { snapshot: null }), { from: room.inviter.wallet });
    expect(side.get(room.id).owner ?? null, 'the owner not read yet').toBeNull();
    expect(side.get(room.id).admins.length, 'its inviter and the admins its card names [round 304 — G1-363]').toBe(2);
    const selfMade = { wallet: room.inviter.wallet, signature: signGroupOwnerSeal({ memberSeed: await groupMemberSeed({ vaultSeed: room.inviter.vaultSeed, groupId: room.record.groupId }), groupId: room.record.groupId, wallet: room.inviter.wallet }) };
    await side.adopt({ ...room.card(CLOCK, { snapshot: null }), ownerSeal: selfMade }, { from: room.inviter.wallet });
    expect(side.get(room.id).ownerSeal ?? null, 'its inviter is not its owner').toBeNull();
  });

  it('GR-R234-01: a key handed over from the wallet a co-admin wrote into the owner seat is not the owner word — the owner own key, its seal on the card, is', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const heir = identityFor(0x62);
    const heirKey = await room.keyOf(heir);
    rosterRows.push(room.rowOf(room.secondKey, GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [{ ...memberEntry(heir, heirKey), wallet: room.second.wallet }], sentAt: room.at(10) })), 1, 10));
    rosterRows.push(room.rowOf(room.ownerKey, GROUP_KIND.ADMIN, decodeGroupPayload(GROUP_KIND.ADMIN, encodeGroupAdmins({ admins: [room.ownerKey, room.inviterKey, heirKey], owner: heirKey, sentAt: room.at(11) })), 51, 11));
    const { runtime: member } = runtimeFor(room.v1, { lane: room.lane() });
    await member.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
    await member.sync();
    await member.sync();
    const held = member.get(room.id);
    expect(held.letIn).toBe(true);
    expect(hex(groupOwnerKey(held)!), 'the heir is the owner').toBe(hex(heirKey));
    expect(held.members.find((m: any) => hex(m.groupKey) === hex(heirKey))?.wallet, 'its seat: the wallet its admitter wrote').toBe(room.second.wallet);
    expect(groupOwnerWallet(held), 'no seal of the heir read yet').toBeNull();
    const { ownerSeal: _old, ...bare } = { ...room.ownerSide.secretFor(room.id), snapshot: null, at: CLOCK };
    const forged = { ...bare, generation: 1, key: hex(bytes(0x6c)), rosterKey: hex(bytes(0x6d)), admitted: true };
    const after = await member.adopt(forged, { from: room.second.wallet });
    expect(currentGroupEpoch(after).generation, 'MEASURED round 234: taken for the owner word by the seat wallet — every device but the owner own moved onto the co-admin key').toBe(0);
    expect(hex(currentGroupEpoch(member.get(room.id)).key)).not.toBe(hex(bytes(0x6c)));
    const heirSeal = { wallet: heir.wallet, signature: signGroupOwnerSeal({ memberSeed: await groupMemberSeed({ vaultSeed: heir.vaultSeed, groupId: room.record.groupId }), groupId: room.record.groupId, wallet: heir.wallet }) };
    const own = { ...bare, generation: 1, key: hex(bytes(0x6e)), rosterKey: hex(bytes(0x6f)), admitted: true };
    expect(currentGroupEpoch(await member.adopt(own, { from: heir.wallet })).generation, 'no seal: not an admin by any seat').toBe(0);
    expect(currentGroupEpoch(await member.adopt({ ...own, ownerSeal: heirSeal }, { from: room.second.wallet })).generation, 'the seal names another wallet than the one the card comes from').toBe(0);
    expect(member.mayAnswer(room.id, heir.wallet), 'its card answered by nobody whose seat names it not').toBe(false);
    expect(member.mayAnswer(room.id, heir.wallet, { ...own, ownerSeal: heirSeal }), '...but by the seal the card carries').toBe(true);
    const taken = await member.adopt({ ...own, ownerSeal: heirSeal }, { from: heir.wallet });
    expect(currentGroupEpoch(taken).generation, 'the owner word: the seal on the card names the wallet it comes from').toBe(1);
    expect(hex(currentGroupEpoch(taken).key)).toBe(hex(bytes(0x6e)));
    expect(groupOwnerWallet(taken), 'a card seal proves its card and names no owner wallet for the room: a card is not a row').toBeNull();
  });

  it('GR-R234-02: a card seal is taken into nothing — the room held is the same record, unpressed or pressed; only the owner own device puts its seal on a card', async () => {
    const rosterRows: any[] = [];
    const member = identityFor(0x63);
    const room = await roomOfThreeAdmins(rosterRows, { members: [member] });
    const { ownerSeal: _seal, ...unsealed } = rosterRows[0].payload;
    rosterRows[0] = { ...rosterRows[0], payload: unsealed };
    const { runtime: other } = runtimeFor(member, { lane: room.lane() });
    await other.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
    await other.sync();
    const held = other.get(room.id);
    expect(held.letIn).toBe(true);
    expect(groupOwnerWallet(held), 'no seal held').toBeNull();
    const ownerCard = { ...room.ownerSide.secretFor(room.id), snapshot: null, at: CLOCK };
    expect(ownerCard.ownerSeal, 'the owner own card carries its seal').toBeTruthy();
    expect(await other.adopt(ownerCard, { from: room.owner.wallet }), 'unpressed: the same record').toBe(held);
    expect(await other.adopt(ownerCard, { from: room.owner.wallet, replacePending: true }), 'pressed, a card of the key held: the same record').toBe(held);
    expect(groupOwnerWallet(other.get(room.id)), 'no owner wallet from a card').toBeNull();
    const rows2: any[] = [];
    const room2 = await roomOfThreeAdmins(rows2, { members: [member] });
    const { runtime: sealedSide } = runtimeFor(member, { lane: room2.lane() });
    await sealedSide.adopt(room2.card(CLOCK - 500), { from: room2.inviter.wallet });
    await sealedSide.sync();
    expect(groupOwnerWallet(sealedSide.get(room2.id)), 'it holds the owner seal from the rows').toBe(room2.owner.wallet);
    expect(sealedSide.secretFor(room2.id).ownerSeal ?? null, 'its card carries none').toBeNull();
    const rows3: any[] = [];
    const room3 = await roomOfThreeAdmins(rows3);
    const { runtime: fresh } = runtimeFor(identityFor(0x66));
    await fresh.adopt(room3.card(CLOCK - 500, { snapshot: null }), { from: room3.inviter.wallet });
    expect(fresh.get(room3.id).owner ?? null, 'the owner not read yet').toBeNull();
    const puppet = identityFor(0x67);
    const selfMade = { wallet: puppet.wallet, signature: signGroupOwnerSeal({ memberSeed: await groupMemberSeed({ vaultSeed: room3.inviter.vaultSeed, groupId: room3.record.groupId }), groupId: room3.record.groupId, wallet: puppet.wallet }) };
    const keyBefore = hex(currentGroupEpoch(fresh.get(room3.id)).key);
    await fresh.adopt({ ...room3.card(CLOCK, { snapshot: null }), key: hex(bytes(0x73)), ownerSeal: selfMade, for: hex(fresh.get(room3.id).self) }, { from: puppet.wallet });
    expect(hex(currentGroupEpoch(fresh.get(room3.id)).key), 'not the owner card').toBe(keyBefore);
  });

  it('GR-R234-03: the owner first act after the update is sealed before any pass; a pointer taken back keeps its seal', async () => {
    const admin = identityFor(0x64);
    const store = createMemoryGroupRecordStore();
    const { runtime } = runtimeFor(admin, { store });
    const record = await runtime.create({ name: 'an update' });
    const id = hex(record.groupId);
    await store.put(id, serializeGroupRecord({ ...runtime.get(id), ownerSeal: null, snapshot: null }));
    const { runtime: updated } = runtimeFor(admin, { store });
    await updated.load();
    expect(updated.get(id).ownerSeal ?? null, 'stored unsealed').toBeNull();
    await expect(updated.ensureSnapshot(id), 'before any pass').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await updated.sync();
    const written = await updated.ensureSnapshot(id);
    expect(written.snapshot, 'MEASURED round 234: an invite before the first pass of the build wrote an unsealed roster').toMatchObject({ sealed: true });
    expect(groupOwnerWallet(updated.get(id))).toBe(admin.wallet);
    expect(updated.secretFor(id).ownerSeal, 'its card carries the seal').toBeTruthy();
    const pointer = { epoch: 1, generation: 0, admin: record.self!, seq: 3, parts: 1, at: CLOCK };
    expect(snapshotFromRevert(snapshotForRevert({ ...pointer, sealed: true }))).toMatchObject({ sealed: true });
    expect('sealed' in snapshotFromRevert(snapshotForRevert(pointer))!, 'an unsealed one as before').toBe(false);
  });

  it('GR-R234-04: a device not let in that holds no seal knows the owner card by the seal it carries — its refusals taken, pressed it replaces the room; without the seal, nothing', async () => {
    const make = async () => {
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows);
      const { ownerSeal: _seal, ...unsealed } = rosterRows[0].payload;
      const elsewhere = identityFor(0x6a).wallet;
      rosterRows[0] = { ...rosterRows[0], payload: { ...unsealed, members: unsealed.members.map((m: any) => (hex(m.groupKey) === hex(room.ownerKey) ? { ...m, wallet: elsewhere } : m)) } };
      const newcomer = identityFor(0x65);
      const newcomerKey = await room.keyOf(newcomer);
      rosterRows.push(await room.change(room.secondKey, room.v2Key, bytes(0x70), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v1Key]], 2, 5));
      const junk = groupRowDigest(`0.${room.day}.${hex(room.secondKey)}.2.${GROUP_KIND.REMOVE}`);
      rosterRows.push(room.admitOf(room.inviterKey, newcomer, newcomerKey, 1, 10));
      rosterRows.push(await room.change(room.ownerKey, room.v1Key, bytes(0x71), [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v2, room.v2Key], [newcomer, newcomerKey]], 51, 12));
      const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
      await side.adopt(room.card(CLOCK - 2_000), { from: room.inviter.wallet });
      await side.sync();
      return { side, room, junk };
    };
    const { side, room, junk } = await make();
    const held = side.get(room.id);
    expect(held.letIn ?? false, 'not let in: the junk change cannot be judged').toBe(false);
    expect(groupOwnerWallet(held), 'no seal held').toBeNull();
    const { ownerSeal: _s, ...bare } = room.card(CLOCK, { refused: [junk] });
    expect(await side.adopt(bare, { from: room.owner.wallet }), 'the owner wallet without a seal is nobody here').toBe(held);
    const after = await side.adopt(room.card(CLOCK, { refused: [junk] }), { from: room.owner.wallet });
    expect(after.cardRefused, 'the owner card, known by its seal, taken for its refusals').toEqual([junk]);
    expect(groupOwnerWallet(after), '...and its seal taken into nothing').toBeNull();
    const second = await make();
    const { ownerSeal: _t, ...bareFresh } = { ...second.room.card(CLOCK), key: hex(bytes(0x72)) };
    const kept = second.side.get(second.room.id);
    expect(hex(currentGroupEpoch(await second.side.adopt(bareFresh, { from: second.room.owner.wallet, replacePending: true })).key), 'no seal: not the owner card').not.toBe(hex(bytes(0x72)));
    expect(second.side.get(second.room.id).cardAt, 'nothing replaced').toBe(kept.cardAt);
    const replaced = await second.side.adopt({ ...second.room.card(CLOCK), key: hex(bytes(0x72)) }, { from: second.room.owner.wallet, replacePending: true });
    expect(hex(currentGroupEpoch(replaced).key), 'the owner card, pressed, replaces the room').toBe(hex(bytes(0x72)));
  });

  it('GR-R235-01: a card pressed is an application made anew — any admin card replaces a room not let in, whatever its generation; a stranger card only while the room knows no roster; unpressed, neither', async () => {
    const make = async (fromMember = false) => {
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows);
      const newcomer = identityFor(0x68);
      const newcomerKey = await room.keyOf(newcomer);
      const next = bytes(0x74);
      rosterRows.push(await room.change(room.ownerKey, room.v2Key, next, [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v1, room.v1Key]], 51, 12));
      const { runtime: side } = runtimeFor(newcomer, { lane: room.lane() });
      await side.adopt(room.card(CLOCK - 2_000), { from: fromMember ? room.v1.wallet : room.inviter.wallet });
      await side.sync();
      const held = side.get(room.id);
      expect(held.letIn ?? false, 'its inviter never let it in').toBe(false);
      expect(held.members.some((m: any) => hex(m.groupKey) === hex(newcomerKey))).toBe(false);
      expect(held.owner instanceof Uint8Array, 'its roster read: it knows the room admins').toBe(true);
      const rosterKey = await groupRosterKey({ key: next, groupId: room.record.groupId, generation: 1 });
      const { ownerSeal: _s, ...plain } = room.ownerSide.secretFor(room.id);
      const card = (generation: number, key: Uint8Array, rk: Uint8Array, at = CLOCK) => ({ ...plain, inviter: hex(room.secondKey), generation, key: hex(key), rosterKey: hex(rk), snapshot: null, at });
      return { side, room, held, card, next, rosterKey };
    };
    const a = await make();
    const pressed = await a.side.adopt(a.card(1, a.next, a.rosterKey), { from: a.room.second.wallet, replacePending: true });
    expect(pressed.invitedFrom, 'MEASURED rounds 229–234: a second admin card, pressed, replaced nothing — the person was held until its first inviter came back').toBe(a.room.second.wallet);
    expect(currentGroupEpoch(pressed).generation).toBe(1);
    expect(hex(currentGroupEpoch(pressed).key)).toBe(hex(a.next));
    const b = await make();
    const later = await b.side.adopt(b.card(3, bytes(0x75), bytes(0x76), CLOCK - 100), { from: b.room.second.wallet, replacePending: true });
    expect(later.invitedFrom).toBe(b.room.second.wallet);
    expect(currentGroupEpoch(later).generation).toBe(3);
    expect(later.owner ?? null, 'a room that knows no admin').toBeNull();
    const back = await b.side.adopt(b.room.card(CLOCK - 2_000), { from: b.room.inviter.wallet, replacePending: true });
    expect(back.invitedFrom, 'MEASURED round 235: no card but its sender replaced such a room — only leaving it by hand').toBe(b.room.inviter.wallet);
    expect(currentGroupEpoch(back).generation).toBe(0);
    const o = await make();
    expect((await o.side.adopt(o.card(1, o.next, o.rosterKey, CLOCK - 3_000), { from: o.room.second.wallet, replacePending: true })).invitedFrom, 'made before its own card').toBe(o.room.inviter.wallet);
    const s = await make();
    const sameGeneration = await s.side.adopt(s.card(0, bytes(0x77), unhex(s.room.ownerSide.secretFor(s.room.id).rosterKey)), { from: s.room.second.wallet, replacePending: true });
    expect(sameGeneration.invitedFrom, 'the room own generation: its first inviter stays').toBe(s.room.inviter.wallet);
    expect(hex(currentGroupEpoch(sameGeneration).key)).not.toBe(hex(bytes(0x77)));
    const m = await make(true);
    expect(m.held.invitedFrom, 'made from a plain member card').toBe(m.room.v1.wallet);
    const overMember = await m.side.adopt(m.card(0, bytes(0x77), unhex(m.room.ownerSide.secretFor(m.room.id).rosterKey)), { from: m.room.second.wallet, replacePending: true });
    expect(overMember.invitedFrom).toBe(m.room.second.wallet);
    const m2 = await make(true);
    expect((await m2.side.adopt(m2.card(0, bytes(0x77), unhex(m2.room.ownerSide.secretFor(m2.room.id).rosterKey)), { from: identityFor(0x69).wallet, replacePending: true })).invitedFrom, 'a stranger card of the room own generation: nobody').toBe(m2.room.v1.wallet);
    const c = await make();
    expect((await c.side.adopt(c.card(0, bytes(0x77), unhex(c.room.ownerSide.secretFor(c.room.id).rosterKey)), { from: identityFor(0x69).wallet, replacePending: true })).invitedFrom, 'a stranger, the room own generation').toBe(c.room.inviter.wallet);
    expect((await c.side.adopt(c.card(1, c.next, c.rosterKey), { from: identityFor(0x69).wallet, replacePending: true })).invitedFrom, 'a later generation, whoever sent it').toBe(identityFor(0x69).wallet);
    const d = await make();
    expect((await d.side.adopt({ ...d.card(1, d.next, d.rosterKey), for: hex(d.held.self) }, { from: d.room.second.wallet })).invitedFrom, 'addressed to it, not pressed: only its inviter or the owner').toBe(d.room.inviter.wallet);
    const e = await make();
    expect((await e.side.adopt({ ...e.card(3, bytes(0x75), bytes(0x76)), admitted: true }, { from: e.room.second.wallet, replacePending: true })).invitedFrom, 'a key handed over').toBe(e.room.inviter.wallet);
  });

  it('GR-R236-01: a room left before it was let in is left at once — its leave written once, nothing kept; written again once, as a member, when an admission after it of what it gave before seats it', async () => {
    let clock = CLOCK;
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0x6b);
    const newcomerKey = await room.keyOf(newcomer);
    const store = createMemoryGroupRecordStore();
    const sent: any[] = [];
    const opts = { store, lane: room.lane(), now: () => clock, send: async (messages: any[]) => { sent.push(...messages); } };
    const first = runtimeFor(newcomer, opts);
    await first.runtime.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
    await first.runtime.sync();
    expect(first.runtime.get(room.id).letIn ?? false, 'waiting: its answer not let in yet').toBe(false);
    const left = await first.runtime.leave(room.id);
    expect(sent.length, 'its roster lane, saying so, and its daily lane (MEASURED round 240: let in already and not read yet, the roster lane alone left it listed for good)').toBe(2);
    expect(left.leaveSent, 'MEASURED rounds 236–238: a mark kept on the device, and every way of reading it a new hole').toEqual({ generation: 0, at: CLOCK, waiting: true });
    const { runtime: side } = runtimeFor(newcomer, opts);
    await side.load();
    expect(side.get(room.id).leaveSent).toEqual({ generation: 0, at: CLOCK, waiting: true });
    rosterRows.push(room.admitOf(room.inviterKey, newcomer, newcomerKey, 1, 1_100));
    clock = CLOCK + 600;
    await side.sync();
    expect(sent.length, 'MEASURED round 242 (self-check, own9 lag forms): unwritten, the person stood listed until a key change').toBe(3);
    expect(side.get(room.id).leaveSent, 'written again as a member').toEqual({ generation: 0, at: CLOCK + 600 });
    clock = CLOCK + 1_200;
    await side.sync();
    expect(sent.length, 'once in a generation').toBe(3);
    const early = identityFor(0x6a);
    let quickClock = CLOCK;
    const quick = runtimeFor(early, { lane: room.lane(), now: () => quickClock });
    await quick.runtime.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
    quickClock = CLOCK + 86_400;
    await quick.runtime.leave(room.id);
    expect(quick.sent.length, 'its leave written into its own roster lane and its daily lane').toBe(2);
    expect(readFileSync('web/group-runtime.mjs', 'utf8')).toContain('waiting ? encodeGroupLeave({ groupKey: record.self, sentAt, waiting: true }) : payload, waiting ? { ownLeave: true, doorFor } : { doorFor });');
  });

  it('GR-R236-02: an invite of a person whose leave waits writes the leave down first — every seat under the wallet in one row, over a clean read, once, as its dialog prices it, and never in the invite way', async () => {
    const recordStore = createMemoryGroupRecordStore();
    const admin = identityFor(0x6c);
    let refuse = false;
    const sent: any[] = [];
    const { runtime } = runtimeFor(admin, { store: recordStore, lane: rosterLane([]), send: async (messages: any[]) => { if (refuse) throw new Error('refused'); sent.push(...messages); } });
    const record = await runtime.create({ name: 'invited back' });
    const id = hex(record.groupId);
    const who = identityFor(0x6d);
    const leaver = await signedAsk(who, record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: identityFor(0x71).vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [leaver, memberEntry(who, otherKey)]);
    const blob: any = await recordStore.get(id);
    blob.leaving = { [hex(leaver.groupKey)]: CLOCK - 60, [hex(otherKey)]: CLOCK - 30 };
    await recordStore.put(id, blob);
    await runtime.load();
    const before = sent.length;
    expect(runtime.leaveWaitingOf(id, who.wallet), 'not over a read that was not clean: not priced').toBeNull();
    await runtime.writeDownLeaveOf(id, who.wallet);
    expect(sent.length, 'and not written').toBe(before);
    await runtime.sync();
    expect(runtime.leaveWaitingOf(id, who.wallet), 'the seats the room still names under that wallet, the oldest first').toMatchObject({ at: CLOCK - 60, count: 2 });
    expect(hex(runtime.leaveWaitingOf(id, who.wallet).groupKey)).toBe(hex(leaver.groupKey));
    expect(runtime.leaveWaitingOf(id, identityFor(0x6e).wallet), 'nobody under that wallet').toBeNull();
    expect(runtime.leaveWaitingOf(id, admin.wallet), 'not its own').toBeNull();
    expect(runtime.controlPlan(id, GROUP_KIND.REMOVE, { leave: true, groupKey: leaver.groupKey }), 'the row the invite dialog prices').toBeTruthy();
    refuse = true;
    await expect(runtime.writeDownLeaveOf(id, who.wallet), 'MEASURED round 237: it threw, and the invite failed with it').resolves.toBeTruthy();
    refuse = false;
    const sentBefore = sent.length;
    await runtime.writeDownLeaveOf(id, who.wallet);
    expect(sent.length, 'MEASURED round 236: the card went out over the seat the person had left — a roster restated it, the answer waited for a press, and the person was out a day on').toBe(sentBefore + 1);
    expect(runtime.get(id).pendingControl.some((e: any) => e.kind === GROUP_KIND.REMOVE && e.ackOf === hex(leaver.groupKey)), 'a leave written down, in flight').toBe(true);
    expect(runtime.leaveWaitingOf(id, who.wallet), 'MEASURED round 237: the first seat only, the other written down in the person place a pass later').toBeNull();
    await runtime.writeDownLeaveOf(id, who.wallet);
    expect(sent.length, 'once').toBe(sentBefore + 1);
    const stays = identityFor(0x6f);
    await runtime.admit(id, [await signedAsk(stays, record.groupId)]);
    const sentNow = sent.length;
    await runtime.writeDownLeaveOf(id, stays.wallet);
    expect(sent.length).toBe(sentNow);
    const many = identityFor(0x72);
    const seats = await Promise.all(Array.from({ length: 66 }, async (_, i) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: bytes(0x10 + i), groupId: record.groupId }))));
    await runtime.admit(id, seats.map((key) => memberEntry(many, key)));
    const manyBlob: any = await recordStore.get(id);
    manyBlob.leaving = { ...(manyBlob.leaving ?? {}), ...Object.fromEntries(seats.map((key, i) => [hex(key), CLOCK - 200 + i])) };
    await recordStore.put(id, manyBlob);
    await runtime.load();
    await runtime.sync();
    expect(runtime.leaveWaitingOf(id, many.wallet)).toMatchObject({ count: 66 });
    const plans = runtime.leaveWriteDownPlans(id, many.wallet);
    expect(plans.length, 'two rows priced').toBe(2);
    expect(runtime.leaveWriteDownPlans(id, identityFor(0x6e).wallet), 'nothing for nobody').toEqual([]);
    const manyBefore = sent.length;
    await runtime.writeDownLeaveOf(id, many.wallet);
    expect(sent.length, 'two rows written').toBe(manyBefore + 2);
    expect(runtime.leaveWriteDownPlans(id, many.wallet), 'in flight: nothing priced again').toEqual([]);
    expect(readFileSync('web/group-runtime.mjs', 'utf8')).toContain("return k === selfHex || !(inFlight.has(k) && latest.get(k) === 'left');");
    const app = readFileSync('web/app.js', 'utf8');
    expect(app.indexOf('await runtime.writeDownLeaveOf(groupId, threadPrimaryWalletRaw(peerThread) ?? null);')).toBeGreaterThan(0);
    expect(app.indexOf('await runtime.writeDownLeaveOf(groupId, threadPrimaryWalletRaw(peerThread) ?? null);'), 'before the snapshot').toBeLessThan(app.indexOf("  await runtime.ensureSnapshot(groupId);\n  const secret = runtime.secretFor(groupId);"));
    expect(app).toContain('      const plans = groupRuntimeInstance?.leaveWriteDownPlans(groupId, threadPrimaryWalletRaw(thread) ?? null) ?? [];');
    expect(app).toContain('  if (leaveWriteDown) {\n    const written = await runtime.writeDownLeaveOf(groupId, threadPrimaryWalletRaw(peerThread) ?? null);');
    expect(app).toContain('    if ((written?.pendingControl ?? []).some((pc) => pc?.ackOf)) await syncGroupsForSend().catch(() => {});');
    expect(app).toContain('      if (plans.length > 0) pricedWriteDowns.add(thread);');
    expect(app).toContain('leaveWriteDown: pricedWriteDowns.has(thread) });');
  });

  it('GR-R239-01: the admission reads the person own roster lanes — an answer or request a leave there does not come after is not let in, and goes for good; the newest request of a row decides; a lane that could not be read holds the admission, one not read whole says nothing', async () => {
    const admin = identityFor(0x6c);
    let clock = CLOCK;
    const leaves: any[] = [];
    let laneFails = false;
    let laneGap = false;
    const lane = { ...rosterLane([]), readRoster: async ({ adminPublicKeys, onShardGap, onShardFailed }: any) => {
      const mine = leaves.filter((r) => adminPublicKeys.some((k: Uint8Array) => hex(k) === hex(r.senderGroupKey)));
      if (mine.length > 0 && laneFails) onShardFailed?.('lane', new Error('429'));
      if (mine.length > 0 && laneGap) onShardGap?.('lane', { reason: 'walk cap' });
      return mine;
    } };
    const recordStore = createMemoryGroupRecordStore();
    const { runtime, sent } = runtimeFor(admin, { lane, now: () => clock, store: recordStore });
    const record = await runtime.create({ name: 'asked and left' });
    const id = hex(record.groupId);
    await runtime.sync();
    const seatedIn = (r: any, key: Uint8Array) => (r?.members ?? []).some((m: any) => hex(m.groupKey) === hex(key));
    const leaveOf = (key: Uint8Array, at: number) => ({
      kind: GROUP_KIND.LEAVE, senderGroupKey: key, payload: { groupKey: key, sentAt: at }, createdAt: at, sentAt: at,
      epoch: Math.floor(at / 86_400), generation: 0, seq: 1, parts: 1, address: 'lane', roster: true,
    });
    const ask = await signedAsk(identityFor(0x6d), record.groupId);
    leaves.push(leaveOf(ask.groupKey, CLOCK - 50));
    await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK - 100 });
    expect((runtime.get(id).candidates ?? []).length).toBe(1);
    const before = sent.length;
    const after = await runtime.admit(id, [{ ...ask, tokenAt: CLOCK - 100 }]);
    expect(seatedIn(after, ask.groupKey), 'MEASURED rounds 236–238: a person who had left was let in by what it gave before, on every device').toBe(false);
    expect(sent.length, 'nothing written').toBe(before);
    expect((runtime.get(id).candidates ?? []).length, 'its request gone').toBe(0);
    expect(runtime.get(id).withdrawnAt?.[hex(ask.groupKey)], 'the leave found, kept').toBe(CLOCK - 50);
    const reloaded = runtimeFor(admin, { lane, now: () => clock, store: recordStore });
    await reloaded.runtime.load();
    expect(reloaded.runtime.get(id).withdrawnAt?.[hex(ask.groupKey)], 'across a relaunch').toBe(CLOCK - 50);
    await runtime.noteCandidate(id, { ...ask, tokenAt: CLOCK - 100 });
    expect((runtime.get(id).candidates ?? []).length, 'the old request read again').toBe(0);
    const tie = await signedAsk(identityFor(0x71), record.groupId);
    leaves.push(leaveOf(tie.groupKey, CLOCK - 50));
    expect(seatedIn(await runtime.admit(id, [{ ...tie, tokenAt: CLOCK - 50 }]), tie.groupKey)).toBe(false);
    clock = CLOCK - 200;
    const invitedBack = identityFor(0x73);
    await runtime.noteInvite(id, { wallet: invitedBack.wallet, keyId: invitedBack.keyId, name: invitedBack.name });
    const resent = identityFor(0x76);
    await runtime.noteInvite(id, { wallet: resent.wallet, keyId: resent.keyId, name: resent.name });
    clock = CLOCK - 20;
    await runtime.noteInvite(id, { wallet: resent.wallet, keyId: resent.keyId, name: resent.name });
    clock = CLOCK;
    const answer = await signedAsk(invitedBack, record.groupId);
    const resentAnswer = await signedAsk(resent, record.groupId);
    leaves.push(leaveOf(answer.groupKey, CLOCK - 50), leaveOf(resentAnswer.groupKey, CLOCK - 50));
    await runtime.noteCandidate(id, { ...answer, tokenAt: CLOCK - 100 });
    expect(seatedIn(runtime.get(id), answer.groupKey), 'not let in').toBe(false);
    expect((runtime.get(id).pendingInvites ?? []).some((i: any) => i.wallet === invitedBack.wallet), 'its invite spent').toBe(false);
    await runtime.noteCandidate(id, { ...resentAnswer, tokenAt: CLOCK - 100 });
    expect((runtime.get(id).pendingInvites ?? []).some((i: any) => i.wallet === resent.wallet), 'a card of it sent after the leave: the invite stands').toBe(true);
    await runtime.noteCandidate(id, { ...resentAnswer, tokenAt: CLOCK - 10 });
    expect(seatedIn(runtime.get(id), resentAnswer.groupKey), 'its answer to the new card: let in').toBe(true);
    const twice = await signedAsk(identityFor(0x74), record.groupId);
    await runtime.noteCandidate(id, { ...twice, tokenAt: CLOCK - 100 });
    await runtime.noteCandidate(id, { ...twice, tokenAt: CLOCK - 10 });
    leaves.push(leaveOf(twice.groupKey, CLOCK - 50));
    const row = (runtime.get(id).candidates ?? []).find((c: any) => hex(c.groupKey) === hex(twice.groupKey));
    expect(seatedIn(await runtime.admit(id, [row]), twice.groupKey), 'asked again after its leave: let in').toBe(true);
    const again = await runtime.admit(id, [{ ...ask, tokenAt: CLOCK - 10 }]);
    expect(seatedIn(again, ask.groupKey)).toBe(true);
    const other = await signedAsk(identityFor(0x6e), record.groupId);
    leaves.push(leaveOf(other.groupKey, CLOCK - 50));
    laneFails = true;
    await expect(runtime.admit(id, [{ ...other, tokenAt: CLOCK - 100 }]), 'pressed again later').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    expect(seatedIn(runtime.get(id), other.groupKey)).toBe(false);
    laneFails = false;
    const walked = await signedAsk(identityFor(0x75), record.groupId);
    leaves.push(leaveOf(walked.groupKey, CLOCK - 50));
    laneGap = true;
    expect(seatedIn(await runtime.admit(id, [{ ...walked, tokenAt: CLOCK - 100 }]), walked.groupKey), 'not read whole: let in').toBe(true);
    laneGap = false;
    const app = readFileSync('web/app.js', 'utf8');
    expect(app).toContain("        error.code = gone ? 'GROUP_REQUEST_GONE' : 'GROUP_REINVITED';");
    expect(readFileSync('web/group-runtime.mjs', 'utf8')).toContain("const viaRoster = isGroupAdmin(record, record.self) || waiting;");
  });

  it('GR-R239-02: an answer already sent a fresh invite, read again, reads no lane of its person — nothing would be let in or sent for it', async () => {
    const admin = identityFor(0xf7);
    const store = createMemoryGroupRecordStore();
    const reads: any[] = [];
    const lane = { ...rosterLane([]), readRoster: async (args: any) => { reads.push(args); return []; } };
    const { runtime } = runtimeFor(admin, { store, lane });
    const record = await runtime.create({ name: 'a fresh invite waits' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const victim = identityFor(0xf8);
    await runtime.admit(id, [memberEntry(victim, await keyOf(victim))]);
    const guest = identityFor(0xf9);
    const card = runtime.secretFor(id);
    await runtime.noteInvite(id, { wallet: guest.wallet, keyId: guest.keyId, name: guest.name, generation: card.generation, epoch: card.epoch });
    const { runtime: side } = runtimeFor(guest);
    await side.adopt(card, { from: admin.wallet });
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, await keyOf(victim), { cutReading: true });
    await chainShows({ runtime, store }, id);
    const answer = { ...parseGroupJoinToken(side.joinTokenFor(id))!, tokenAt: CLOCK - 10 };
    await runtime.noteCandidate(id, answer);
    expect(runtime.get(id).pendingInvites.find((i: any) => i.wallet === guest.wallet), 'the fresh invite waits').toMatchObject({ re: true });
    const guestKey = hex(await keyOf(guest));
    const ofGuest = () => reads.filter((r) => (r.adminPublicKeys ?? []).some((k: Uint8Array) => hex(k) === guestKey)).length;
    const before = ofGuest();
    for (let i = 0; i < 3; i += 1) await runtime.noteCandidate(id, answer);
    expect(ofGuest() - before, 'MEASURED round 239: 15 to 128 chain reads at every opening of the members card').toBe(0);
  });

  it('GR-R241-01: the admission reads a generation it holds only the roster key of — its days gone from the window, generation 0 above all', async () => {
    const admin = identityFor(0xf7);
    const store = createMemoryGroupRecordStore();
    const reads: number[] = [];
    const leaves: any[] = [];
    const lane = { ...rosterLane([]), readRoster: async ({ generation, adminPublicKeys }: any) => {
      reads.push(Number(generation));
      return leaves.filter((r) => Number(r.generation) === Number(generation) && adminPublicKeys.some((k: Uint8Array) => hex(k) === hex(r.senderGroupKey)));
    } };
    const { runtime } = runtimeFor(admin, { store, lane });
    const record = await runtime.create({ name: 'a generation past its window' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const victim = identityFor(0xf8);
    await runtime.admit(id, [memberEntry(victim, await keyOf(victim))]);
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, await keyOf(victim), { cutReading: true });
    await chainShows({ runtime, store }, id);
    expect(Number(currentGroupEpoch(runtime.get(id)).generation)).toBe(1);
    const blob: any = await store.get(id);
    blob.epochs = blob.epochs.filter((e: any) => Number(e.generation) !== 0);
    await store.put(id, blob);
    await runtime.load();
    expect(runtime.get(id).epochs.some((e: any) => Number(e.generation) === 0)).toBe(false);
    const ask = await signedAsk(identityFor(0x7e), record.groupId);
    leaves.push({ kind: GROUP_KIND.LEAVE, senderGroupKey: ask.groupKey, payload: { groupKey: ask.groupKey, waiting: true, sentAt: CLOCK - 50 }, createdAt: CLOCK - 50,
      sentAt: CLOCK - 50, epoch: Math.floor(CLOCK / 86_400), generation: 0, seq: 1, parts: 1, address: 'lane', roster: true });
    const after = await runtime.admit(id, [{ ...ask, tokenAt: CLOCK - 100 }]);
    expect(reads, 'generation 0 read by its roster key').toContain(0);
    expect((after.members ?? []).some((m: any) => hex(m.groupKey) === hex(ask.groupKey)), 'MEASURED round 240: not read, and the person who left was let in').toBe(false);
  });

  it('GR-R241-02: a leave of a room not let into yet goes in one transfer — both copies or neither — priced as written, and is followed for the week', async () => {
    let clock = CLOCK;
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    const newcomer = identityFor(0x6b);
    const store = createMemoryGroupRecordStore();
    const transfers: number[] = [];
    let refuse = false;
    let reads = 0;
    const base = room.lane();
    const lane = { ...base, readRoster: async (args: any) => { reads += 1; return base.readRoster(args); } };
    const opts = { store, lane, now: () => clock, send: async (messages: any[]) => { if (refuse) throw new Error('not enough on the balance'); transfers.push(messages.length); } };
    const { runtime } = runtimeFor(newcomer, opts);
    await runtime.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
    await runtime.sync();
    const plans = runtime.leavePlans(room.id);
    expect(plans.map((p: any) => p.lane)).toEqual(['roster', 'daily']);
    expect(plans.every((p: any) => p.plan?.parts?.length > 0)).toBe(true);
    refuse = true;
    await expect(runtime.leave(room.id)).rejects.toThrow();
    expect(transfers.length).toBe(0);
    expect(Number(runtime.get(room.id).leftAt ?? 0), 'MEASURED round 241: a balance for one row wrote the marked copy alone, and the press said done').toBe(0);
    refuse = false;
    const left = await runtime.leave(room.id);
    expect(transfers, 'one transfer, two rows').toEqual([2]);
    expect(left.leaveSent?.waiting).toBe(true);
    const { runtime: relaunched } = runtimeFor(newcomer, opts);
    await relaunched.load();
    expect(relaunched.get(room.id).leaveSent?.waiting, 'kept across a relaunch').toBe(true);
    clock = CLOCK + 3_600;
    reads = 0;
    await relaunched.sync();
    expect(reads).toBeGreaterThan(0);
    clock = CLOCK + 8 * 86_400;
    reads = 0;
    await relaunched.sync();
    expect(reads, 'not past the week').toBe(0);
  });

  it('GR-R241-03: the admission reads a generation unless a later one began before the application — by its first key or the close noted before it — and the answer own', () => {
    const roster = Object.fromEntries(Array.from({ length: 13 }, (_, g) => [String(g), new Uint8Array(32).fill(g + 1)]));
    const firstKeys = (day: number) => Object.fromEntries(Array.from({ length: 8 }, (_, i) => [String(5 + i), { key: 'aa'.repeat(32), epoch: day + i }]));
    const record: any = { epochs: [{ generation: 12, epoch: 104 }], rosterKeys: roster, rekeyKeys: firstKeys(60) };
    expect(groupLeaveReadGenerations(record, 100).map((g: any) => g.generation), 'MEASURED round 241: generations 0 to 4 read for every day since the application').toEqual([12]);
    expect(groupLeaveReadGenerations(record, 100)[0].first).toBe(100);
    expect(groupLeaveReadGenerations(record, 100, 2).map((g: any) => g.generation), 'the answer own, whatever its age').toEqual([2, 12]);
    const flood: any = { ...record, rekeyKeys: firstKeys(101), closedAt: { 3: 98 * 86_400 + 600 } };
    expect(groupLeaveReadGenerations(flood, 100).map((g: any) => g.generation)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12]);
    expect(groupLeaveReadGenerations(flood, 100).find((g: any) => g.generation === 5).first, 'a generation read from its first day').toBe(101);
    expect(groupLeaveReadGenerations({ ...record, rekeyKeys: {} }, 100).map((g: any) => g.generation)).toEqual(Array.from({ length: 13 }, (_, g) => g));
  });

  it('GR-R241-04: a lane of the person that could not be read holds the admission at once — the lanes after it are not read for it', async () => {
    const admin = identityFor(0xf7);
    const store = createMemoryGroupRecordStore();
    const reads: number[] = [];
    const lane = { ...rosterLane([]), readRoster: async ({ generation, onShardFailed }: any) => {
      reads.push(Number(generation));
      if (Number(generation) === 0) onShardFailed?.('lane');
      return [];
    } };
    const { runtime } = runtimeFor(admin, { store, lane });
    const record = await runtime.create({ name: 'a read refused' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const victim = identityFor(0xf8);
    await runtime.admit(id, [memberEntry(victim, await keyOf(victim))]);
    await ownRowsShown({ runtime, store }, id);
    await runtime.remove(id, await keyOf(victim), { cutReading: true });
    await chainShows({ runtime, store }, id);
    const ask = await signedAsk(identityFor(0x7e), record.groupId);
    reads.length = 0;
    await expect(runtime.admit(id, [{ ...ask, tokenAt: CLOCK - 100 }])).rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    expect(reads, 'MEASURED round 241: every lane read before the admission was held, and again at every retry').toEqual([0]);
  });

  it('GR-R242-02: a leave written as not let in is written again once into its own generation when an admission after it of an application before it seats the key there, with no key change after it', async () => {
    for (const [label, admittedAt, asked, rewrites] of [
      ['an admin behind the leave lets in the application from before it', 1_100, 800, true],
      ['an admission saying nothing', 1_100, 0, true],
      ['asked again after the leave, let in', 1_100, 1_050, false],
    ] as const) {
      let clock = CLOCK;
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows);
      const newcomer = identityFor(0x6b);
      const newcomerKey = await room.keyOf(newcomer);
      const { runtime, sent } = runtimeFor(newcomer, { lane: room.lane(), now: () => clock });
      await runtime.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
      await runtime.sync();
      await runtime.leave(room.id);
      const written = sent.length;
      expect(runtime.get(room.id)?.leaveSent?.waiting, `${label}: written as not let in`).toBe(true);
      rosterRows.push(room.admitOf(room.inviterKey, newcomer, newcomerKey, 1, admittedAt, asked));
      clock = CLOCK + 3_600;
      await runtime.sync();
      const once = sent.length;
      expect(once > written, `${label}: MEASURED round 242 (self-check, own9 lag k0) the person stood listed with no key change after the admission`).toBe(rewrites);
      clock = CLOCK + 3_700;
      await runtime.sync();
      clock = CLOCK + 7_200;
      await runtime.sync();
      expect(sent.length, `${label}: once in a generation`).toBe(once);
      const held = runtime.get(room.id);
      if (rewrites) {
        expect(held?.leaveSent?.waiting, `${label}: written again as a member`).toBeUndefined();
        expect(Number(held?.leaveSent?.generation), `${label}: into the generation it went into`).toBe(0);
      } else {
        expect(held?.leaveSent?.waiting, `${label}: the first leave left as it was`).toBe(true);
      }
    }
  });

  it('GR-R244-01: a leave is sent whole, one row or two: the wallet reads its balance in its lane first; a message is not', async () => {
    const rosterRows: any[] = [];
    const room = await roomOfThreeAdmins(rosterRows);
    for (const [label, waiting] of [['not let in yet: two rows', true], ['a member: one row', false]] as const) {
      const person = identityFor(waiting ? 0x6b : 0x6c);
      const personKey = await room.keyOf(person);
      if (!waiting) rosterRows.push(room.admitOf(room.inviterKey, person, personKey, 2, 100));
      const routes: any[] = [];
      const { runtime } = runtimeFor(person, { lane: room.lane(), send: async (_messages: any[], route: any) => { routes.push(route ?? {}); } });
      await runtime.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
      await runtime.sync();
      if (!waiting) {
        expect(runtime.get(room.id)?.letIn, `${label}: let in`).toBe(true);
        await runtime.say(room.id, 'hello');
        expect(routes.at(-1)?.whole ?? false, `${label}: a message is not sent whole`).toBe(false);
      }
      await runtime.leave(room.id);
      expect(routes.at(-1)?.whole, `${label}: MEASURED round 244 (G1-242) a one-row leave skipped for its balance, the press saying done`).toBe(true);
    }
  });

  it('GR-R242-03: an admission answers a leave written as not let in for an application after the leave on the chain clock, once the leave is read back', async () => {
    for (const [label, readBack, asked, rewrites] of [
      ['the leave read back', true, 975, false],
      ['the leave read back, an application from before it', true, 900, true],
      ['the leave not read back yet: the device moment of the press', false, 975, true],
    ] as const) {
      for (const hidden of [false, true]) {
      let clock = CLOCK;
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows);
      const newcomer = identityFor(0x6b);
      const newcomerKey = await room.keyOf(newcomer);
      const store = createMemoryGroupRecordStore();
      let declineOwn = false;
      const ownLane = `0:${'6b'.repeat(32)}`;
      const lane = room.lane();
      const { runtime, sent } = runtimeFor(newcomer, { store, now: () => clock, lane: { ...lane,
        buckets: async ({ epochs, memberPublicKeys }: any) => memberPublicKeys.filter((k: Uint8Array) => hex(k) === hex(newcomerKey)).flatMap(() => epochs.map((e: any) => ({ address: ownLane, epoch: Number(e.epoch), generation: Number(e.generation ?? 0), member: newcomerKey }))),
        read: async ({ onShardFailed }: any) => { if (declineOwn) onShardFailed(ownLane, new Error('429')); return []; },
      } });
      await runtime.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
      await runtime.sync();
      await runtime.leave(room.id);
      const held = runtime.get(room.id);
      expect(Number(held.leftAt), `${label}: the moment its rows carry`).toBe(CLOCK);
      if (readBack) {
        await store.put(room.id, serializeGroupRecord({ ...held, leaveSent: { ...held.leaveSent, chainAt: CLOCK - 45 } }));
        await runtime.load();
      }
      const written = sent.length;
      rosterRows.push(room.admitOf(room.inviterKey, newcomer, newcomerKey, 1, 1_100, asked));
      declineOwn = hidden;
      clock = CLOCK + 3_600;
      await runtime.sync();
      clock = CLOCK + 3_700;
      await runtime.sync();
      expect(sent.length > written, `${label}${hidden ? ', its own lane declined' : ''}: MEASURED rounds 242 (G1-237) and 243 (G1-240) the person who asked again was written out by its left device`)
        .toBe(rewrites && !(hidden && !readBack));
      }
    }
  });

  it('GR-R242-01: a leave written as not let in is written again over a seat by an admission of an application from before it, not by one of an application after it', async () => {
    for (const [label, admittedAt, asked, rewrites] of [
      ['let in while away, before the leave', 900, 800, true],
      ['an admin behind the leave lets in the application from before it', 1_100, 800, true],
      ['asked again after the leave, let in', 1_100, 1_050, false],
      ['an admission saying an application later than itself', 1_100, 1_150, true],
      ['an admission saying nothing', 1_100, 0, true],
    ] as const) {
      let clock = CLOCK;
      const rosterRows: any[] = [];
      const room = await roomOfThreeAdmins(rosterRows);
      const newcomer = identityFor(0x6b);
      const newcomerKey = await room.keyOf(newcomer);
      const store = createMemoryGroupRecordStore();
      const { runtime, sent } = runtimeFor(newcomer, { store, lane: room.lane(), now: () => clock });
      await runtime.adopt(room.card(CLOCK - 500), { from: room.inviter.wallet });
      await runtime.sync();
      await runtime.leave(room.id);
      const written = sent.length;
      rosterRows.push(room.admitOf(room.inviterKey, newcomer, newcomerKey, 1, admittedAt, asked));
      rosterRows.push(await room.change(room.ownerKey, room.v2Key, bytes(0x61),
        [[room.owner, room.ownerKey], [room.inviter, room.inviterKey], [room.second, room.secondKey], [room.v1, room.v1Key], [newcomer, newcomerKey]], 51, 1_200));
      clock = CLOCK + 3_600;
      await runtime.sync();
      clock = CLOCK + 3_700;
      await runtime.sync();
      expect(sent.length > written, `${label}: MEASURED round 241 (G1) the leave went into the closed generation alone; an admission answers it only for an application after it`).toBe(rewrites);
      const kept = asked > 0 && asked <= admittedAt ? CLOCK - 1_000 + asked : 0;
      expect(Number(runtime.get(room.id)?.admittedAsk ?? 0), `${label}: the moment kept`).toBe(kept);
      const { runtime: relaunched } = runtimeFor(newcomer, { store, lane: room.lane(), now: () => clock });
      await relaunched.load();
      expect(Number(relaunched.get(room.id)?.admittedAsk ?? 0), `${label}: kept across a relaunch`).toBe(kept);
    }
  });

  it('GR-R303-01 (R6.4, round 303 — G1-361): no removal while a row of this device\'s other than a roster is in flight — its key change\'s roster, written at the press, would name what that row did', async () => {
    const admin = identityFor(0xf1);
    const guest = identityFor(0xf2);
    const other = identityFor(0xf3);
    const { runtime, store } = runtimeFor(admin);
    const record = await runtime.create({ name: 'in flight' });
    const id = hex(record.groupId);
    const guestKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: guest.vaultSeed, groupId: record.groupId }));
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(guest, guestKey)]);
    await ownRowsShown({ runtime, store }, id);
    await runtime.admit(id, [memberEntry(other, otherKey)]);
    await expect(runtime.remove(id, guestKey, { cutReading: true }), 'its admission in flight').rejects.toMatchObject({ code: 'GROUP_ROOM_BEHIND' });
    await ownRowsShown({ runtime, store }, id);
    const removed = await runtime.remove(id, guestKey, { cutReading: true });
    expect(removed.members.some((m: any) => hex(m.groupKey) === hex(guestKey)), 'read back: removed').toBe(false);
  });

  it('GR-R304-01 (R2.1, round 304 — G1-363): a roster owed — its send lost under a card — is written again by the next pass', async () => {
    const admin = identityFor(0xf4);
    const { runtime, store, sent } = runtimeFor(admin);
    const record = await runtime.create({ name: 'owed' });
    const id = hex(record.groupId);
    await store.put(id, serializeGroupRecord({ ...runtime.get(id), rosterOwed: true, snapshot: null }));
    await runtime.load();
    const before = sent.length;
    await runtime.sync();
    expect(sent.length, 'a roster written').toBeGreaterThan(before);
    expect([runtime.get(id)!.rosterOwed ?? false, Boolean(runtime.get(id)!.snapshot)], 'paid, pointed at').toEqual([false, true]);
  });

  it('GR-R326-01 (R2.1, round 326 — G1-409): a roster owed is not written in a pass that took a key change — as this device\'s own leave', () => {
    const runtime = readFileSync('web/group-runtime.mjs', 'utf8');
    expect(runtime).toContain('if (!tookKeyChange) current = await writeOwedRoster(current);');
    expect(runtime).toContain('if (current.leftAt && current.leftHere === true && walked.rosterReadClean === true && !tookKeyChange');
  });

  it('GR-R327-01 (R5.2, round 327 — G1-413): its inviter\'s roster taken as its base, naming it, lets a device in as the card\'s own snapshot does', () => {
    const store = readFileSync('web/group-store.mjs', 'utf8');
    expect(store).toContain("&& (pointed.payload?.members ?? []).some((m) => m?.groupKey instanceof Uint8Array && sameKey(m.groupKey, record.self));");
    expect(store).toContain('const based = seatsSelf && Array.isArray(baseOnly.baseAt) ? { ...baseOnly, baseSeated: { generation: Number(pointed.generation ?? 0), stamp: baseOnly.baseAt } } : baseOnly;');
    expect(readFileSync('web/group-runtime.mjs', 'utf8')).toContain('const base = record.baseSeated && Array.isArray(record.baseSeated.stamp) ? record.baseSeated : null;');
  });

  it('GR-R328-01 (R5.2, round 328 — G1-414): the owner\'s roster the fold holds, taken as its base and naming it, lets a device in as its inviter\'s does', () => {
    const store = readFileSync('web/group-store.mjs', 'utf8');
    expect(store).toContain("&& /^[0-9a-f]{64}$/i.test(record.invitedBy) && (hex(pointed.senderGroupKey ?? new Uint8Array()) === record.invitedBy.toLowerCase()\n        || (ownerNow instanceof Uint8Array && sameKey(pointed.senderGroupKey, ownerNow)))\n      && (pointed.payload?.members ?? []).some(");
  });

  it('GR-R304-02 (R2.1, round 304 — G1-363, G5-356): a card names the room\'s admins — its newcomer reads every admin\'s lanes; and a room that holds no base takes a card its person presses, from an admin it knows', async () => {
    const owner = identityFor(0xf5);
    const second = identityFor(0xf6);
    const newcomer = identityFor(0xf7);
    const { runtime, store } = runtimeFor(owner);
    const record = await runtime.create({ name: 'admins named' });
    const id = hex(record.groupId);
    const secondKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: second.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(second, secondKey)]);
    await runtime.setAdmins(id, [record.self!, secondKey]);
    await ownRowsShown({ runtime, store }, id);
    const card = runtime.secretFor(id);
    expect([...card.admins].sort(), 'the giver\'s admins').toEqual([hex(record.self!), hex(secondKey)].sort());
    expect(parseGroupInviteToken(encodeGroupInviteToken(card))!.admins.sort(), 'on the wire').toEqual([hex(record.self!), hex(secondKey)].sort());
    const { runtime: side, store: sideStore } = runtimeFor(newcomer);
    await side.adopt({ ...card, snapshot: null }, { from: owner.wallet });
    expect(isGroupAdmin(side.get(id)!, secondKey), 'MEASURED round 303 (G1-363): the other admin no admin there — its key change never read').toBe(true);
    await sideStore.put(id, serializeGroupRecord({ ...side.get(id)!, awaitingBase: true, letIn: true, invitedBy: undefined }));
    await side.load();
    await runtime.sync();
    await runtime.ensureSnapshot(id);
    const pointing = runtime.secretFor(id);
    expect(Boolean(pointing.snapshot), 'the card points at a roster').toBe(true);
    const pressed = await side.adopt(pointing, { from: owner.wallet, replacePending: true });
    expect([Boolean(pressed.snapshot), pressed.snapshotApplied], 'the card\'s pointer its way in').toEqual([true, false]);
  });

  it('GR-R5-01b: a lost removal of a person the winning change removed too is not made again — a key change for nobody', async () => {
    const admin = identityFor(0xd1);
    const other = identityFor(0xd2);
    const victim = identityFor(0xd3);
    const rosterRows: any[] = [];
    const { runtime, store, sent } = runtimeFor(admin, { lane: rosterLane(rosterRows) });
    const record = await runtime.create({ name: 'same cut' });
    const id = hex(record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    const victimKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: victim.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(other, otherKey), memberEntry(victim, victimKey)]);
    await runtime.setAdmins(id, [record.self!, otherKey]);
    const shownRows = runtime.get(id)!.pendingControl;
    await ownRowsShown({ runtime, store }, id);
    const removed = await runtime.remove(id, victimKey, { cutReading: true });
    const own = removed.pendingControl.find((e: any) => e.kind === GROUP_KIND.REMOVE && e.rekey);
    const epoch = Math.floor(CLOCK / 86_400);
    const everyone = [{ groupKey: record.self!, x25519PublicKey: admin.x25519PublicKey, mlKem768PublicKey: admin.mlKem768PublicKey }, memberEntry(other, otherKey)];
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(own.epoch), generation: Number(own.generation ?? 0), seq: Number(own.seq), kind: GROUP_KIND.REMOVE, roster: true,
      senderGroupKey: record.self!, sentAt: CLOCK, createdAt: CLOCK,
      payload: { groupKey: victimKey, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: bytes(0x6e), members: everyone }), sentAt: CLOCK },
    });
    rosterRows.push({
      address: rosterLaneOf(otherKey), epoch, generation: 0, seq: 1, kind: GROUP_KIND.REMOVE, roster: true,
      senderGroupKey: otherKey, sentAt: CLOCK - 100, createdAt: CLOCK - 100,
      payload: { groupKey: victimKey, generation: 1, envelope: await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: bytes(0x6d), members: everyone }), sentAt: CLOCK - 100 },
    });
    const echo = (kind: number, payload: any, at: number) => {
      const e = shownRows.find((p: any) => p.kind === kind)!;
      rosterRows.push({ address: rosterLaneOf(record.self!), epoch: Number(e.epoch), generation: Number(e.generation ?? 0), seq: Number(e.seq), kind, roster: true, senderGroupKey: record.self!, sentAt: at, createdAt: at, payload: { ...payload, sentAt: at } });
    };
    echo(GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(other, otherKey), memberEntry(victim, victimKey)], sentAt: CLOCK - 300 })), CLOCK - 300);
    echo(GROUP_KIND.ADMIN, { admins: [record.self!, otherKey], owner: record.self! }, CLOCK - 200);
    const sentBefore = sent.length;
    await runtime.sync();
    const [later] = await runtime.sync();
    expect(sent.length, 'MEASURED round 199: a second paid key change for nobody').toBe(sentBefore);
    expect(later.record.lostRetry ?? []).toEqual([]);
    expect(later.record.members.some((m: any) => hex(m.groupKey) === hex(victimKey))).toBe(false);
  });

  it('GR-R5-02: a member admitted by a roster row read this pass has their lane read this same pass — the states batch is completed after the fold', async () => {
    const owner = identityFor(0xc4);
    const other = identityFor(0xc5);
    const newcomer = identityFor(0xc6);
    const laneOf = (k: Uint8Array, epoch: number) => `0:${hex(k).slice(0, 48)}${epoch.toString(16).padStart(16, '0')}`;
    const rosterRows: any[] = [];
    const statesSeen: string[][] = [];
    const readStates = vi.fn(async (addresses: string[]) => new Map(addresses.map((a) => [a, { status: 'active' }])));
    const { runtime } = runtimeFor(owner, {
      readStates,
      lane: rosterLane(rosterRows, {
        buckets: async ({ epochs, memberPublicKeys }: any) => memberPublicKeys.flatMap((k: Uint8Array) => epochs.map((e: any) => ({ address: laneOf(k, Number(e.epoch)), epoch: Number(e.epoch), generation: Number(e.generation ?? 0), member: k }))),
        read: async ({ states }: any) => { statesSeen.push([...(states?.keys?.() ?? [])]); return []; },
      }),
    });
    const record = await runtime.create({ name: 'newcomers' });
    const id = hex(record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(other, otherKey)]);
    await runtime.setAdmins(id, [record.self!, otherKey]);
    const newKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: newcomer.vaultSeed, groupId: record.groupId }));
    const epoch = Math.floor(CLOCK / 86_400);
    rosterRows.push({
      address: rosterLaneOf(otherKey), epoch, generation: 0, seq: 1, kind: GROUP_KIND.ADMIT, roster: true,
      senderGroupKey: otherKey, sentAt: CLOCK, createdAt: CLOCK,
      payload: decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(newcomer, newKey)], sentAt: CLOCK })),
    });
    const echo = (kind: number, payload: any, at: number) => {
      const e = runtime.get(id)!.pendingControl.find((p: any) => p.kind === kind)!;
      rosterRows.push({ address: rosterLaneOf(record.self!), epoch: Number(e.epoch), generation: Number(e.generation ?? 0), seq: Number(e.seq), kind, roster: true, senderGroupKey: record.self!, sentAt: at, createdAt: at, payload: { ...payload, sentAt: at } });
    };
    echo(GROUP_KIND.ADMIT, decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(other, otherKey)], sentAt: CLOCK - 2 })), CLOCK - 2);
    echo(GROUP_KIND.ADMIN, { admins: [record.self!, otherKey], owner: record.self! }, CLOCK - 1);
    readStates.mockClear();
    statesSeen.length = 0;
    const [pass] = await runtime.sync();
    expect(pass.record.members.some((m: any) => hex(m.groupKey) === hex(newKey)), 'the admit folded').toBe(true);
    expect(readStates, 'one batch before the fold, one for the lanes the fold added').toHaveBeenCalledTimes(2);
    expect(readStates.mock.calls[1][0], "the second batch is the newcomer's lanes only").toEqual([laneOf(newKey, epoch)]);
    expect(statesSeen[0], "and the read had the newcomer's state").toContain(laneOf(newKey, epoch));
    readStates.mockClear();
    await runtime.sync();
    expect(readStates).toHaveBeenCalledTimes(1);
  });

  it('GR-R5-03: a rekey envelope addressed to this device that will not open is final — nothing adopted, noted, and no write held for it', async () => {
    const admin = identityFor(0xc7);
    const other = identityFor(0xc8);
    let clock = CLOCK;
    const rosterRows: any[] = [];
    const trouble: string[] = [];
    const { runtime } = runtimeFor(admin, { now: () => clock, lane: rosterLane(rosterRows), onError: (where: string, e: any) => { trouble.push(`${where}: ${e?.message ?? e}`); } });
    const record = await runtime.create({ name: 'held' });
    const id = hex(record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(other, otherKey)]);
    await runtime.setAdmins(id, [record.self!, otherKey]);
    const yesterday = Math.floor(CLOCK / 86_400);
    const ownAdmit = runtime.get(id)!.pendingControl.find((e: any) => e.kind === GROUP_KIND.ADMIT)!;
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(ownAdmit.epoch), generation: Number(ownAdmit.generation ?? 0), seq: Number(ownAdmit.seq), kind: GROUP_KIND.ADMIT, roster: true,
      senderGroupKey: record.self!, sentAt: CLOCK - 1, createdAt: CLOCK - 1,
      payload: decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(other, otherKey)], sentAt: CLOCK - 1 })),
    });
    const ownAdmin = runtime.get(id)!.pendingControl.find((e: any) => e.kind === GROUP_KIND.ADMIN)!;
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(ownAdmin.epoch), generation: Number(ownAdmin.generation ?? 0), seq: Number(ownAdmin.seq), kind: GROUP_KIND.ADMIN, roster: true,
      senderGroupKey: record.self!, sentAt: CLOCK, createdAt: CLOCK,
      payload: { admins: [record.self!, otherKey], owner: record.self!, sentAt: CLOCK },
    });
    clock = CLOCK + 86_400;
    const sound = await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: bytes(0x7c), members: [
      { groupKey: record.self!, x25519PublicKey: admin.x25519PublicKey, mlKem768PublicKey: admin.mlKem768PublicKey },
      { groupKey: otherKey, x25519PublicKey: other.x25519PublicKey, mlKem768PublicKey: other.mlKem768PublicKey },
    ] });
    const corrupt = Uint8Array.from(sound);
    const mine = [hex(record.self!), hex(otherKey)].sort().indexOf(hex(record.self!));
    corrupt[44 + (mine + 1) * 1156 - 1] ^= 0xff;
    const rowWith = (envelope: Uint8Array, seq: number) => ({
      address: rosterLaneOf(otherKey), epoch: yesterday, generation: 0, seq, kind: GROUP_KIND.REMOVE, roster: true,
      senderGroupKey: otherKey, sentAt: CLOCK + 10 + seq, createdAt: CLOCK + 10 + seq,
      payload: { groupKey: bytes(0x99), generation: 1, envelope, sentAt: CLOCK + 10 + seq },
    });
    rosterRows.push(rowWith(corrupt, 1));
    const [held] = await runtime.sync();
    expect(held.record.epochs.some((e: any) => e.generation === 1), 'nothing adopted from a corrupt envelope').toBe(false);
    expect(trouble.some((line) => line.startsWith('rekey')), 'said').toBe(true);
    expect(held.record.rosterCursor, 'MEASURED before: held at the row\'s day, every write refused with it').toBe(Math.floor(clock / 86_400));
    await expect(runtime.say(id, 'still in the room')).resolves.toBeTruthy();
    await expect(runtime.setAdmins(id, [record.self!]), 'the owner\'s moderation is not held').resolves.toBeTruthy();
    rosterRows.push(rowWith(sound, 2));
    trouble.length = 0;
    const [adopted] = await runtime.sync();
    expect(adopted.record.epochs.some((e: any) => e.generation === 1), `a sound envelope adopts; trouble: ${trouble.join(' | ') || 'none'}`).toBe(true);
  });

  it('GR-R5-04: adopting a room this device already holds keeps the held record; a left room is re-entered; an invite from the future is refused', async () => {
    const owner = identityFor(0xc9);
    const guest = identityFor(0xca);
    const { runtime } = runtimeFor(owner);
    const record = await runtime.create({ name: 'twice' });
    const id = hex(record.groupId);
    const secret = runtime.secretFor(id);
    const side = runtimeFor(guest);
    await side.runtime.adopt(secret);
    await side.runtime.sync();
    await expect(side.runtime.say(id, 'here'), 'MEASURED before: sent, paid, and read by nobody').rejects.toMatchObject({ code: 'GROUP_NOT_LET_IN' });
    const held = side.runtime.get(id)!;
    const again = await side.runtime.adopt(secret);
    notReplaced(again, held, 'the second restorer does not replace what the first folded');
    await side.runtime.leave(id);
    expect(side.runtime.get(id)!.leftAt).toBeTruthy();
    const back = await side.runtime.adopt(secret);
    expect(back.leftAt ?? null, 'a fresh invite re-enters a left room').toBeNull();
    await expect(side.runtime.adopt({ ...secret, groupId: 'cd'.repeat(32), epoch: Math.floor(CLOCK / 86_400) + 5 })).rejects.toThrow(/future/);
  });



  it('GR-R6-01: an admin learned this pass has their roster lane read this same pass — the twin of the member rule', async () => {
    const owner = identityFor(0xd1);
    const other = identityFor(0xd2);
    const third = identityFor(0xd3);
    const newcomer = identityFor(0xd4);
    const rosterRows: any[] = [];
    const asked: string[][] = [];
    const { runtime } = runtimeFor(owner, {
      lane: rosterLane(rosterRows, {
        readRoster: async ({ generation, adminPublicKeys }: any) => {
          asked.push(adminPublicKeys.map((a: Uint8Array) => hex(a)));
          return rosterRows.filter((r) => r.generation === generation && adminPublicKeys.some((a: Uint8Array) => hex(a) === hex(r.senderGroupKey)));
        },
      }),
    });
    const record = await runtime.create({ name: 'appointed' });
    const id = hex(record.groupId);
    const keyOf = async (who: any) => groupMemberPublicKey(await groupMemberSeed({ vaultSeed: who.vaultSeed, groupId: record.groupId }));
    const [otherKey, thirdKey, newKey] = await Promise.all([keyOf(other), keyOf(third), keyOf(newcomer)]);
    await runtime.admit(id, [memberEntry(other, otherKey), memberEntry(third, thirdKey)]);
    await runtime.setAdmins(id, [record.self!, otherKey]);
    const epoch = Math.floor(CLOCK / 86_400);
    const ownAdmit = runtime.get(id)!.pendingControl.find((e: any) => e.kind === GROUP_KIND.ADMIT)!;
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch: Number(ownAdmit.epoch), generation: Number(ownAdmit.generation ?? 0), seq: Number(ownAdmit.seq), kind: GROUP_KIND.ADMIT, roster: true,
      senderGroupKey: record.self!, sentAt: CLOCK + 1, createdAt: CLOCK + 1,
      payload: decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(other, otherKey), memberEntry(third, thirdKey)], sentAt: CLOCK + 1 })),
    });
    rosterRows.push({
      address: rosterLaneOf(record.self!), epoch, generation: 0, seq: 7, kind: GROUP_KIND.ADMIN, roster: true,
      senderGroupKey: record.self!, sentAt: CLOCK + 5, createdAt: CLOCK + 5,
      payload: { admins: [record.self!, otherKey, thirdKey], owner: record.self!, sentAt: CLOCK + 5 },
    });
    rosterRows.push({
      address: rosterLaneOf(thirdKey), epoch, generation: 0, seq: 1, kind: GROUP_KIND.ADMIT, roster: true,
      senderGroupKey: thirdKey, sentAt: CLOCK + 6, createdAt: CLOCK + 6,
      payload: decodeGroupPayload(GROUP_KIND.ADMIT, encodeGroupAdmit({ members: [memberEntry(newcomer, newKey)], sentAt: CLOCK + 6 })),
    });
    asked.length = 0;
    const [pass] = await runtime.sync();
    expect(pass.record.admins.map(hex).sort(), 'the admin was learned').toEqual([hex(record.self!), hex(otherKey), hex(thirdKey)].sort());
    expect(asked.some((set) => set.includes(hex(thirdKey))), 'the new admin\'s lane was asked for in the same pass').toBe(true);
    expect(asked[0], 'and not in the first read, which the record could not know about').not.toContain(hex(thirdKey));
    expect(pass.record.members.some((m: any) => hex(m.groupKey) === hex(newKey)), 'the member they seated is seated here').toBe(true);
    expect(pass.record.rosterCursor, 'every lane read clean: the cursor moves').toBe(epoch);
  });

  it('GR-R6-02: a rekey that will not open holds nothing — no cursor, no lane read again for it', async () => {
    const admin = identityFor(0xd5);
    const other = identityFor(0xd6);
    let clock = CLOCK;
    const rosterRows: any[] = [];
    const forgotten: string[] = [];
    const { runtime } = runtimeFor(admin, { now: () => clock, lane: rosterLane(rosterRows, { forgetShards: (addresses: string[]) => { forgotten.push(...addresses); } }) });
    const record = await runtime.create({ name: 'held again' });
    const id = hex(record.groupId);
    const otherKey = groupMemberPublicKey(await groupMemberSeed({ vaultSeed: other.vaultSeed, groupId: record.groupId }));
    await runtime.admit(id, [memberEntry(other, otherKey)]);
    await runtime.setAdmins(id, [record.self!, otherKey]);
    const ownAdmin = runtime.get(id)!.pendingControl.find((e: any) => e.kind === GROUP_KIND.ADMIN)!;
    rosterRows.push({ address: rosterLaneOf(record.self!), epoch: Number(ownAdmin.epoch), generation: Number(ownAdmin.generation ?? 0), seq: Number(ownAdmin.seq), kind: GROUP_KIND.ADMIN, roster: true, senderGroupKey: record.self!, sentAt: CLOCK, createdAt: CLOCK, payload: { admins: [record.self!, otherKey], owner: record.self!, sentAt: CLOCK } });
    const yesterday = Math.floor(CLOCK / 86_400);
    clock = CLOCK + 86_400;
    const sound = await sealGroupRekeyEnvelope({ groupId: record.groupId, generation: 1, newKey: bytes(0x7b), members: [{ groupKey: record.self!, x25519PublicKey: admin.x25519PublicKey, mlKem768PublicKey: admin.mlKem768PublicKey }] });
    const corrupt = Uint8Array.from(sound);
    corrupt[corrupt.length - 1] ^= 0xff;
    rosterRows.push({ address: rosterLaneOf(otherKey), epoch: yesterday, generation: 0, seq: 1, kind: GROUP_KIND.REMOVE, roster: true, senderGroupKey: otherKey, sentAt: CLOCK + 10, createdAt: CLOCK + 10, payload: { groupKey: bytes(0x99), generation: 1, envelope: corrupt, sentAt: CLOCK + 10 } });
    const [held] = await runtime.sync();
    expect(held.record.rosterCursor, 'MEASURED before: the day of the row').toBe(Math.floor(clock / 86_400));
    expect(forgotten, 'no lane read again for an envelope that will not open on any pass').not.toContain(rosterLaneOf(otherKey));
    void yesterday;
  });

});
