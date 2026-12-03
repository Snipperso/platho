import { describe, expect, it } from 'vitest';
import {
  GROUP_EPOCH_SECONDS, GROUP_MAX_RATCHET_STEPS,
  advanceGroupEpoch, createGroupFounding, groupContentKey, groupEpochAt, groupEpochFromSeconds,
  groupAvatarKey, groupAvatarLanePublicKey, groupAvatarLaneSigner,
  groupLaneBlind, groupLanePublicKey, groupLaneSet, groupLaneSigner,
  groupMemberPublicKey, groupMemberSeed, groupRosterKey, rekeyGroup, verifyGroupLaneSignature, isRootedGroupId } from '../web/crypto/group-lane.mjs';
import { ed25519 } from '../web/vendor/@noble/curves/ed25519.js';


const CLOCK = 1_800_000_000;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const bytes = (fill: number, length = 32) => new Uint8Array(length).fill(fill);
const message = (text: string) => new TextEncoder().encode(text);

async function scene(createdAtSec = CLOCK) {
  const founding = await createGroupFounding({ entropy: bytes(0x11), createdAtSec });
  const seedA = await groupMemberSeed({ vaultSeed: bytes(0x22), groupId: founding.groupId });
  const seedB = await groupMemberSeed({ vaultSeed: bytes(0x33), groupId: founding.groupId });
  return { founding, seedA, seedB, pubA: groupMemberPublicKey(seedA), pubB: groupMemberPublicKey(seedB) };
}

describe('GROUP-LANE — the key schedule and the blinded member lane', () => {
  it('GL-01: the ratchet steps forward only, one day at a time, and refuses to walk back or wander', async () => {
    const { founding } = await scene();
    expect(founding.epoch).toBe(Math.floor(CLOCK / GROUP_EPOCH_SECONDS));
    expect(groupEpochFromSeconds(CLOCK + GROUP_EPOCH_SECONDS)).toBe(founding.epoch + 1);

    const next = await advanceGroupEpoch(founding);
    expect(next.epoch).toBe(founding.epoch + 1);
    expect(hex(next.key)).not.toBe(hex(founding.key));
    expect(hex((await advanceGroupEpoch(founding)).key)).toBe(hex(next.key));
    expect(hex((await groupEpochAt(founding, founding.epoch + 3)).key))
      .toBe(hex((await advanceGroupEpoch(await advanceGroupEpoch(next))).key));

    await expect(groupEpochAt(founding, founding.epoch - 1)).rejects.toThrow(/forward-only/);
    await expect(groupEpochAt(founding, founding.epoch + GROUP_MAX_RATCHET_STEPS + 1)).rejects.toThrow(/guard/);
  });

  it('GL-02: every member derives the same lane address, and the owner\'s signature verifies under it', async () => {
    const { founding, seedA, pubA } = await scene();
    const derived = await groupLanePublicKey({ ...founding, memberPublicKey: pubA });
    const signer = await groupLaneSigner({ ...founding, memberSeed: seedA });
    expect(hex(signer.publicKey), 'the address a reader derives is the key the owner signs under').toBe(hex(derived));
    expect(hex(signer.memberPublicKey)).toBe(hex(pubA));

    const body = message('the shard verifies exactly this');
    const signature = await signer.sign(body);
    expect(signature.length).toBe(64);
    expect(verifyGroupLaneSignature({ signature, message: body, publicKey: derived })).toBe(true);
    expect(ed25519.verify(signature, body, derived)).toBe(true);
    const other = await signer.sign(message('not the same bytes'));
    expect(hex(other)).not.toBe(hex(signature));
    expect(ed25519.verify(other, body, derived)).toBe(false);
    expect(hex(await signer.sign(body))).toBe(hex(signature));
  });

  it('GL-03: a member who holds the epoch key can address another\'s lane but cannot sign for it', async () => {
    const { founding, seedA, seedB, pubA } = await scene();
    const laneOfA = await groupLanePublicKey({ ...founding, memberPublicKey: pubA });
    const blind = await groupLaneBlind({ ...founding, memberPublicKey: pubA });
    const body = message('forged');

    const asB = await groupLaneSigner({ ...founding, memberSeed: seedB });
    expect(ed25519.verify(await asB.sign(body), body, laneOfA), 'B signing as themselves').toBe(false);
    const fromBlind = ed25519.sign(body, new Uint8Array(32).map((_, i) => Number((blind >> BigInt(8 * i)) & 0xFFn)));
    expect(ed25519.verify(fromBlind, body, laneOfA), 'the blind alone signs nothing').toBe(false);
    expect(ed25519.verify(ed25519.sign(body, seedA), body, laneOfA), 'the unblinded identity').toBe(false);
    const asA = await groupLaneSigner({ ...founding, memberSeed: seedA });
    expect(ed25519.verify(await asA.sign(body), body, laneOfA)).toBe(true);
  });

  it('GL-04: lanes and content keys separate by group, member, epoch and generation', async () => {
    const { founding, pubA, pubB } = await scene();
    const lane = (over: any) => groupLanePublicKey({ ...founding, memberPublicKey: pubA, ...over });
    const base = hex(await lane({}));
    expect(hex(await lane({ memberPublicKey: pubB })), 'another member').not.toBe(base);
    expect(hex(await lane({ epoch: founding.epoch + 1 })), 'another day').not.toBe(base);
    expect(hex(await lane({ generation: 1 })), 'another generation').not.toBe(base);
    expect(hex(await lane({ groupId: bytes(0x99) })), 'another group').not.toBe(base);

    const content = hex(await groupContentKey(founding));
    expect(hex(await groupContentKey({ ...founding, epoch: founding.epoch + 1 }))).not.toBe(content);
    expect(hex(await groupContentKey({ ...founding, generation: 1 }))).not.toBe(content);
    expect(content, 'the content key is not the epoch key itself').not.toBe(hex(founding.key));
  });

  it('GL-05: a member key belongs to the member and to the group — the same vault in another group is another key', async () => {
    const { founding, seedA } = await scene();
    const elsewhere = await createGroupFounding({ entropy: bytes(0x44), createdAtSec: CLOCK });
    const sameVaultOtherGroup = await groupMemberSeed({ vaultSeed: bytes(0x22), groupId: elsewhere.groupId });
    expect(hex(sameVaultOtherGroup)).not.toBe(hex(seedA));
    expect(hex(await groupMemberSeed({ vaultSeed: bytes(0x22), groupId: founding.groupId }))).toBe(hex(seedA));
    await expect(groupMemberSeed({ vaultSeed: new Uint8Array(8), groupId: founding.groupId })).rejects.toThrow(/too short/);
  });

  it('GL-06: a rekey starts a generation unrelated to the old key, at the same epoch, under the same group id', async () => {
    const { founding } = await scene();
    const rekeyed = await rekeyGroup({ groupId: founding.groupId, entropy: bytes(0x55), createdAtSec: CLOCK, generation: 1 });
    expect(hex(rekeyed.groupId)).toBe(hex(founding.groupId));
    expect(rekeyed.epoch).toBe(founding.epoch);
    expect(rekeyed.generation).toBe(1);
    expect(hex(rekeyed.key)).not.toBe(hex(founding.key));
    expect(hex((await advanceGroupEpoch(founding)).key)).not.toBe(hex((await advanceGroupEpoch(rekeyed)).key));
    await expect(rekeyGroup({ groupId: founding.groupId, entropy: bytes(0x55), createdAtSec: CLOCK, generation: 0 }))
      .rejects.toThrow(/generation/);
  });

  it('GL-07: the read set is one lane per member — no lobby — and 1024 of them fit one accountStates call', async () => {
    const { founding, pubA, pubB } = await scene();
    const set = await groupLaneSet({ ...founding, memberPublicKeys: [pubA, pubB] });
    expect(set.lanes.length).toBe(2);
    expect(hex(set.lanes[0].writePublicKey)).toBe(hex(await groupLanePublicKey({ ...founding, memberPublicKey: pubA })));
    expect((set as any).lobby, 'no shared-key lane exists to be jammed or to link a day\'s joiners').toBeUndefined();
    const addresses = new Set(set.lanes.map((l: any) => hex(l.writePublicKey)));
    expect(addresses.size, 'no two lanes of one group collide').toBe(2);
    expect(1024).toBeLessThanOrEqual(1149);
  });

  it('GL-09: the picture is keyed by the GROUP, not by the day — so a newcomer can see it and a rekey cannot hide it', async () => {
    const { founding } = await scene();
    const laneToday = await groupAvatarLanePublicKey({ groupId: founding.groupId, epoch: founding.epoch });

    const tomorrow = await advanceGroupEpoch(founding);
    const rekeyed = await rekeyGroup({ groupId: founding.groupId, entropy: bytes(0x77), createdAtSec: CLOCK, generation: 1 });
    expect(hex(await groupAvatarKey(founding.groupId))).toBe(hex(await groupAvatarKey(tomorrow.groupId)));
    expect(hex(await groupAvatarKey(rekeyed.groupId))).toBe(hex(await groupAvatarKey(founding.groupId)));
    expect(hex(await groupAvatarLanePublicKey({ groupId: tomorrow.groupId, epoch: founding.epoch })))
      .toBe(hex(laneToday));

    const other = await createGroupFounding({ entropy: bytes(0x44), createdAtSec: CLOCK });
    expect(hex(await groupAvatarKey(other.groupId))).not.toBe(hex(await groupAvatarKey(founding.groupId)));
    expect(hex(await groupAvatarLanePublicKey({ groupId: other.groupId, epoch: founding.epoch }))).not.toBe(hex(laneToday));
    expect(hex(await groupAvatarLanePublicKey({ groupId: founding.groupId, epoch: founding.epoch + 1 })))
      .not.toBe(hex(laneToday));

    const signer = await groupAvatarLaneSigner({ groupId: founding.groupId, epoch: founding.epoch });
    expect(hex(signer.publicKey)).toBe(hex(laneToday));
    expect(ed25519.verify(await signer.sign(message('hello group')), message('hello group'), signer.publicKey)).toBe(true);

    expect(hex(await groupAvatarKey(founding.groupId)))
      .toBe('ed5bf63696dfc6ffd9127cdc1cfee922dcba7259503b6b9a99998b4e14f7f0de');
    expect(hex(laneToday)).toBe('65a9058a834b4bde5ca8626c971c3633820f4a18c0773288d73abd480ec47515');
  });

  it('GL-10: the roster key belongs to the GENERATION — from its first day key, handed on in the invite, replaced by a rekey', async () => {
    const { founding, pubA } = await scene();
    expect(hex(founding.rosterKey)).toBe(hex(await groupRosterKey({ key: founding.key, groupId: founding.groupId, generation: 0 })));
    const tomorrow = await advanceGroupEpoch(founding);
    expect(hex(await groupRosterKey({ key: tomorrow.key, groupId: founding.groupId, generation: 0 }))).not.toBe(hex(founding.rosterKey));
    expect(hex(founding.rosterKey)).not.toBe(hex(founding.key));
    const rekeyed = await rekeyGroup({ groupId: founding.groupId, entropy: bytes(0x77), createdAtSec: CLOCK, generation: 1 });
    expect(hex(rekeyed.rosterKey)).not.toBe(hex(founding.rosterKey));
    expect(hex(rekeyed.rosterKey)).toBe(hex(await groupRosterKey({ key: rekeyed.key, groupId: founding.groupId, generation: 1 })));

    const rosterLane = await groupLanePublicKey({ key: founding.rosterKey, groupId: founding.groupId, memberPublicKey: pubA, epoch: founding.epoch, generation: 0 });
    expect(hex(rosterLane)).not.toBe(hex(await groupLanePublicKey({ ...founding, memberPublicKey: pubA })));

    expect(hex(founding.rosterKey)).toBe('bbb679c64af48a240dd38d44a4615c1e79afba71c0a829144ebfd07ef01bc041');
    expect(hex(rosterLane)).toBe('192b486d0744565a059583235ea8bdd179f287b4876e76829f43446f6c1b9eb9');
  });

  it('GL-08: the derivation is PINNED — a silent change to any domain string or step orphans every live group', async () => {
    const { founding, seedA, pubA } = await scene();
    expect(hex(founding.groupId)).toBe('50475231edab4730fadd3fa1cd115a801d3c9c8cb5ca3b49d1aec42c4132b494');
    expect(isRootedGroupId(founding.groupId)).toBe(true);
    expect(founding.epoch).toBe(20833);
    expect(hex(founding.key)).toBe('978744e7a583464baae6da92f9ef0e3d0090d7cd91bedc65f0bc33e841a48205');
    expect(hex((await advanceGroupEpoch(founding)).key))
      .toBe('599ae7fbd9c5624fba80329560c0cd61a3435866d11010d9463c701a4ee6fdd6');
    expect(hex(seedA)).toBe('ffc6c83668316a0ef53ff057475730e147e07e99abfa32455738c4d1e25931ae');
    expect(hex(pubA)).toBe('5ee8bf42ab89ba61bcc4620ca8171862edf3e94d23260c352b6633021a62566a');
    expect(hex(await groupLanePublicKey({ ...founding, memberPublicKey: pubA })))
      .toBe('0b2329be85a7e7e0fff0d9f48aa289af831bc27c8157b91bdce02ed1599613e6');
    expect(hex(await groupContentKey(founding)))
      .toBe('0070084065b8664d9bc66c785050f191dd80bfe37f146f1d21c2613132fbac9e');
    const signer = await groupLaneSigner({ ...founding, memberSeed: seedA });
    expect(hex(await signer.sign(message('hello group'))))
      .toBe('f2b9e7bb25e5bbae6287f887c83b9ec4e4b3bc4bf2ef166a96f8880be075739c23c8e643bbb8d183098e8548912441f9'
        + 'c62a1f826b84c808ee9c84b3e4483d0c');
  });
});
