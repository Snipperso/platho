
import {
  GROUP_KIND, GROUP_AVATAR_HEADER_BYTES, encodeGroupAdmins, encodeGroupAdmit, encodeGroupAvatar, encodeGroupJoinToken,
  encodeGroupLeave, encodeGroupProfile, encodeGroupMute, encodeGroupHide, isGroupRowKey, groupExcerptIn, encodeGroupRemove, encodeGroupRoster, encodeGroupText, groupAvatarHash,
  groupCapsulePlan, groupRekeyEnvelopeBytes, openGroupRekeyEnvelope, sealGroupRekeyEnvelope, isValidMemberKeys, groupRekeyEnvelopeNames,
  groupEntryFeeIn, groupRekeyEnvelopeRecipients, verifyGroupRekeyEnvelope, groupMemberKeysWrappable, GROUP_REMOVE_ALSO_MAX,
  groupRootIn, groupRootBytes, groupRootOfFounding,
} from './group-protocol.mjs?v=58';
import {
  advanceGroupWindow, adoptGroupGeneration, clearPendingGroupInvite, createGroupRecord,
  currentGroupEpoch, groupMemberPublicKeys, groupOwnerKey, groupRemovalPlan, groupRosterKeyFor, isGroupAdmin, isGroupOwner, isGroupMuted, groupHiddenForRoster, matchPendingGroupInvite,
  nextGroupSeq, noteGroupCandidate, noteGroupRosterKey, noteGroupSeq, notePendingGroupInvite, parseGroupCandidate,
  parseGroupRecord, serializeGroupCandidate, foldGroupRows, groupEverAdmins, groupBaseFromSnapshot,
  serializeGroupRecord, groupEpochsToRead, markGroupEpochsRead, noteGroupSeqFromRows, noteSeenSeq, pruneSeenSeq, GROUP_UNREAD_DAYS_PER_PASS,
  groupMember, memberForLog, notePendingControl, noteRosterSeen, settlePendingControl, snapshotForRevert, noteSeenSeqs, createPerKeyLock,
  groupOwnerWallet, groupRemovedAt, groupAdmittedAt, groupRemovalsForRoster, noteGroupCandidatePaid, noteGroupRemoval, declineGroupCandidate,
  groupCandidateAskedAt, groupCandidateAnsweredFor, noteGroupCandidateAsked, noteGroupCandidateHeld, groupSeatedInTime, groupKeyPrint, groupDayPrint, groupRowDigest,
  holdsGroupGeneration, noteGroupAccessOwed, clearGroupAccessOwed, catchUpGroupGeneration, groupAdminByWallet, pendingInviteBehind,
  pendingGroupRekeys, pendingGroupRekeyStamps, markGroupRekeyBad, noteGroupRekeyKey, dropGroupGeneration, settleGroupRekeyEnvelopes, groupGenerationClaim, groupRekeyNeed,
  groupPinsForRoster, groupPinGone, GROUP_MEMBERS_MAX, isGroupPairPin, foldGroupRowsAgainIfLate, GROUP_LANE_AHEAD_S,
  stampBefore, GROUP_CONTROL_ABANDON_S, noteGroupOwnerSeal, groupLeaveReadGenerations,
  groupRecoveryEntry, groupsRecoverySecret, groupRosterAsOf, groupRootKeys, asGroupBaseRow,
} from './group-store.mjs?v=197';
import {
  createGroupFounding, groupEpochFromSeconds, groupMemberPublicKey, groupMemberSeed, groupRosterKey, rekeyGroup,
  isValidGroupKey, GROUP_EPOCH_SECONDS, GROUP_KEY_BYTES, GROUP_MAX_RATCHET_STEPS, groupEpochAt, signGroupJoin, verifyGroupJoin, signGroupOwnerSeal,
  verifyGroupOwnerSeal, isRootedGroupId, signGroupFounding, signGroupOwnerLink, verifyGroupRoot,
} from './crypto/group-lane.mjs?v=16';

function rosterReadsLeftBehind(record) {
  const behind = record.previousRoster;
  if (!behind) return [];
  const rosterKey = groupRosterKeyFor(record, Number(behind.generation));
  if (!rosterKey) return [];
  const epochs = [];
  for (let e = Math.max(Number(behind.from), Number(behind.to) - GROUP_ROSTER_HORIZON_DAYS); e <= Number(behind.to); e += 1) epochs.push(e);
  return [{ rosterKey, generation: Number(behind.generation), epochs }];
}

export function rosterReadsOfPreviousGeneration(record, today) {
  const held = Object.keys(record.rosterKeys ?? {}).map(Number).filter((g) => Number.isInteger(g) && g < Number(today.generation));
  if (held.length === 0) return [];
  const previousGeneration = Math.max(...held);
  const rosterKey = groupRosterKeyFor(record, previousGeneration);
  if (!rosterKey) return [];
  const adopted = record.epochs.filter((e) => Number(e.generation) === Number(today.generation)).map((e) => Number(e.epoch));
  if (adopted.length === 0) return [];
  const adoptionEpoch = Math.min(...adopted);
  const ownClaim = record.epochs.some((e) => Number(e.generation) === Number(today.generation) && e.speculative === true);
  if (adoptionEpoch < Number(today.epoch) - 2 && !ownClaim) return [];
  const epochs = [];
  for (let e = adoptionEpoch - 1; e <= Number(today.epoch); e += 1) epochs.push(e);
  return [{ rosterKey, generation: previousGeneration, epochs }];
}
import { buildGroupAvatarPublishMessages, buildGroupPublishMessages } from './group-lane-send.mjs?v=134';
import { createGroupReadLane, groupLaneBuckets, groupRosterBuckets } from './group-lane-read.mjs?v=131';
import { addrKey } from './shard-discovery.mjs?v=110';
import { CUTOVER_EPOCH, generationForEpochAt } from './cutover-epoch.mjs?v=7';

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const sameKey = (a, b) => a instanceof Uint8Array && b instanceof Uint8Array && hex(a) === hex(b);

export const GROUP_LEFT_READ_S = 15 * 60;

export const GROUP_ROSTER_HORIZON_DAYS = 366;

export const GROUP_JOIN_REQUEST_FRESH_S = 7 * 86_400;

export const GROUP_REMAKE_DEFERS = 3;

function randomEntropy(random) {
  if (typeof random === 'function') return random(32);
  const out = new Uint8Array(32);
  globalThis.crypto.getRandomValues(out);
  return out;
}

export function createGroupRuntime({
  store, identity, send, vaultRouting, readMessagesWithSource, readStates, readLastSeq = null,
  requests = null,
  readEntryPayment = null,
  clock = null,
  publishValue, now = () => Math.floor(Date.now() / 1000), boundary = CUTOVER_EPOCH, random = null, onError = null,
  onAdmitted = null,
  onKeyTaken = null,
  sameWallet = null,
  lane: injectedLane = null,
}) {
  if (!store) throw new Error('createGroupRuntime requires a record store');
  if (typeof send !== 'function') throw new Error('createGroupRuntime requires send()');
  const lane = injectedLane ?? createGroupReadLane({ readMessagesWithSource });
  const records = new Map();
  const pruneKeys = new Map();
  const laneDeepWalk = new Map();
  const BOOKKEEPING_MAX = 4_096;
  const laneClockMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());
  const note = (where, error) => { try { onError?.(where, error); } catch { } };
  const walletsMatch = typeof sameWallet === 'function' ? sameWallet : undefined;

  const remember = (record) => { records.set(hex(record.groupId), record); return record; };

  const queueList = async (groupIdHex) => {
    if (!requests) return null;
    try { return (await requests.list(groupIdHex)).map(parseGroupCandidate); } catch (error) { note('requests', error); return null; }
  };

  const lastPersisted = new Map();
  const persist = async (record) => {
    const id = hex(record.groupId);
    records.set(id, record);
    if (lastPersisted.get(id)?.record === record) return record;
    try {
      const serialized = serializeGroupRecord(record);
      const text = JSON.stringify(serialized);
      if (lastPersisted.get(id)?.text === text) { lastPersisted.set(id, { record, text }); return record; }
      await store.put(id, serialized);
      lastPersisted.set(id, { record, text });
    } catch (error) { note('persist', error); }
    return record;
  };

  const refuseLeft = (record) => { if (record?.leftAt) throw new Error('this device has left the room'); };
  const selfMember = (self) => ({
    groupKey: self,
    wallet: identity.wallet ?? null,
    keyId: identity.keyId ?? null,
    name: identity.name ?? null,
    x25519PublicKey: identity.x25519PublicKey ?? null,
    mlKem768PublicKey: identity.mlKem768PublicKey ?? null,
  });

  const nudgeKeyTaken = (groupId, from) => {
    if (typeof onKeyTaken !== 'function') return;
    const id = typeof groupId === 'string' ? groupId : hex(groupId);
    setTimeout(() => { Promise.resolve().then(() => onKeyTaken({ groupId: id, from })).catch((error) => note('key taken', error)); }, 0);
  };
  const nudgeAdmitted = (groupId) => {
    if (typeof onAdmitted !== 'function') return;
    const id = hex(groupId);
    setTimeout(() => { Promise.resolve().then(() => onAdmitted({ groupId: id })).catch((error) => note('admitted', error)); }, 0);
  };

  const clockTrusted = () => (typeof clock?.trusted === 'function' ? clock.trusted() !== false : true);
  const getFresh = async (groupId) => {
    const record = records.get(String(groupId));
    if (!record) return null;
    if (typeof clock?.settle === 'function') await clock.settle();
    const advanced = await sealOwnSeat(await advanceGroupWindow(record, now()));
    return advanced === record ? record : persist(advanced);
  };


  const provenLive = new Set();
  const PROVEN_LIVE_LIMIT = 4_096;
  const proveLive = (lane) => {
    if (provenLive.has(lane)) return;
    if (provenLive.size >= PROVEN_LIVE_LIMIT) provenLive.delete(provenLive.values().next().value);
    provenLive.add(lane);
  };
  const provenLiveKeys = new Set();
  const laneKeyOf = (state) => `${String(state.groupId)}|${state.lane === 'roster' ? 'r.' : ''}${state.epoch}.${state.generation}`;
  const proveLiveKey = (state) => {
    const key = laneKeyOf(state);
    if (provenLiveKeys.has(key)) return;
    if (provenLiveKeys.size >= PROVEN_LIVE_LIMIT) provenLiveKeys.delete(provenLiveKeys.values().next().value);
    provenLiveKeys.add(key);
  };

  const withChainFloor = async (record, state, buckets, { always = false } = {}) => {
    const [bucket] = await buckets();
    if (!bucket) return { record, live: false };
    const lane = String(bucket.address).toLowerCase();
    if (!always && nextGroupSeq(record, state) > 1 && provenLive.has(lane)) return { record, live: true };
    if (typeof readLastSeq !== 'function') return { record, live: false };
    let floorRead;
    try { floorRead = await readLastSeq(bucket.address); } catch (error) {
      if (error?.code === 'TIMEOUT' || error?.code === 'QUEUE_TIMEOUT') throw error;
      floorRead = await readLastSeq(bucket.address);
    }
    const floor = Number(floorRead);
    if (!(Number.isFinite(floor) && floor > 0)) return { record, live: false };
    proveLive(lane);
    proveLiveKey(state);
    return { record: noteGroupSeq(record, { ...state, seq: floor }), live: true };
  };

  const doorArgs = async (epoch, groupId = null) => {
    if (groupId !== null) refuseMovedGeneration(groupId, epoch);
    const common = { value: publishValue, ...(boundary === undefined ? {} : { boundary }) };
    if (generationForEpochAt(Number(epoch), boundary) < 18) return { ...common, door: 'direct' };
    const routing = await vaultRouting();
    return { ...common, door: 'vault', vaultAddress: routing.vaultAddress, feeDue: routing.feeDue, deployVault: routing.deployVault === true,
      prices: routing.prices ?? null, deployFlight: routing.deployFlight ?? null };
  };
  const routeOf = (args) => ({ door: args.door, vaultAddress: args.vaultAddress ?? null, deployVault: args.deployVault === true, deployFlight: args.deployFlight ?? null });
  const unroute = (args) => {
    try { args?.deployFlight?.settle?.(false); } catch { }
  };

  const publish = async (given, kind, payload, { floorEveryTime = false, doorFor = null } = {}) => {
    const state = { groupId: given.groupId, ...currentGroupEpoch(given) };
    const { record, live } = await withChainFloor(given, state, () => groupLaneBuckets({ state, memberPublicKeys: [given.self], boundary }), { always: floorEveryTime });
    const memberSeed = await groupMemberSeed({ vaultSeed: identity.vaultSeed, groupId: record.groupId });
    const firstSeq = nextGroupSeq(record, state);
    const args = doorFor ? await doorFor(state.epoch) : await doorArgs(state.epoch, record.groupId);
    let built;
    try {
      built = await buildGroupPublishMessages({ state, memberSeed, kind, payload, firstSeq, sentAt: now(), ...args, attachStateInit: !live });
    } catch (error) { unroute(args); throw error; }
    return { messages: built.messages, firstSeq, lastSeq: built.lastSeq, count: built.count, wireBytes: built.wireBytes, state, record, route: routeOf(args) };
  };

  const publishAvatar = async (record, epoch, payload, firstSeq, secret, args = null) => buildGroupAvatarPublishMessages({
    groupId: record.groupId, epoch, payload, firstSeq, sentAt: now(), secret, ...(args ?? await doorArgs(epoch, record.groupId)),
  });

  const SNAPSHOT_MAX_ADMITS = 16;
  const SNAPSHOT_MAX_DAYS = 14;

  const sealIn = (seal) => (seal && typeof seal.wallet === 'string'
    ? { wallet: seal.wallet, signature: seal.signature instanceof Uint8Array ? seal.signature : (/^[0-9a-f]{128}$/i.test(String(seal.signature ?? '')) ? unhexBytes(String(seal.signature)) : null) }
    : seal && typeof seal.w === 'string' && /^[0-9a-f]{128}$/i.test(String(seal.s ?? '')) ? { wallet: seal.w, signature: unhexBytes(String(seal.s)) } : null);
  const becameOwnerAt = (record) => {
    const self = record?.self instanceof Uint8Array ? hex(record.self) : '';
    let at = 0;
    for (const entry of record?.controlLog ?? []) {
      if (Number(entry.kind) === GROUP_KIND.ADMIN && entry.owner === self && entry.sender !== self) at = Math.max(at, Number(entry.stamp?.[0] ?? 0));
    }
    return at;
  };
  const sealOf = (record) => {
    const owner = groupOwnerKey(record);
    return owner && record?.ownerSeal && record.ownerSeal.o === hex(owner) ? { w: record.ownerSeal.w, s: record.ownerSeal.s } : null;
  };
  const sealOwnSeat = async (record) => {
    if (!record || !(record.self instanceof Uint8Array) || !isGroupOwner(record, record.self)) return record;
    const wallet = typeof identity.wallet === 'string' ? identity.wallet.trim() : '';
    if (!wallet) return record;
    const seat = groupMember(record, record.self);
    const fixed = seat && seat.wallet !== wallet ? { ...record, members: record.members.map((m) => (sameKey(m.groupKey, record.self) ? { ...m, wallet } : m)) } : record;
    if (fixed.ownerSeal?.o === hex(record.self) && fixed.ownerSeal.w === wallet) return fixed;
    const signature = signGroupOwnerSeal({ memberSeed: await seedOf(record.groupId), groupId: record.groupId, wallet });
    return { ...fixed, ownerSeal: { o: hex(record.self), w: wallet, s: hex(signature) } };
  };
  const seatsShown = (record) => {
    const inFlight = new Set((record.pendingControl ?? []).filter((pc) => Number(pc.kind) === GROUP_KIND.ADMIT)
      .flatMap((pc) => (pc.members ?? []).map((m) => String(m?.groupKey ?? '').toLowerCase())));
    if (inFlight.size === 0) return record.members;
    const latest = new Map();
    for (const e of record.controlLog ?? []) {
      const kind = Number(e.kind);
      if (kind === GROUP_KIND.REMOVE || kind === GROUP_KIND.LEAVE) for (const k of e.keys ?? []) latest.set(String(k).toLowerCase(), kind === GROUP_KIND.LEAVE ? 'left' : 'removed');
      if (kind === GROUP_KIND.ADMIT) for (const m of e.members ?? []) latest.set(String(m?.groupKey ?? '').toLowerCase(), 'in');
    }
    const selfHex = record.self instanceof Uint8Array ? hex(record.self) : '';
    return record.members.filter((m) => { const k = hex(m.groupKey); return k === selfHex || !(inFlight.has(k) && latest.get(k) === 'left'); });
  };
  const rosterSnapshotPayload = (record, { kc = false } = {}) => encodeGroupRoster({
    kc,
    members: seatsShown(record), admins: record.admins, name: record.name, owner: record.owner ?? null,
    avatar: record.avatar ?? null, sentAt: now(), ownerSeal: sealOf(record),
    asOf: groupRosterAsOf(record),
    muted: record.muted ?? [], hidden: groupHiddenForRoster(record.hidden),
    entryFee: record.entryFee ?? null, removals: groupRemovalsForRoster(record.removals),
    pins: groupPinsForRoster(record),
  });
  const ackInFlight = new Map();
  const leavesWaitingUnder = (record, wallet) => {
    if (!record || record.leftAt || typeof wallet !== 'string' || wallet.length === 0 || !isGroupAdmin(record, record.self)) return [];
    const id = hex(record.groupId);
    if (lastReadClean.get(id) !== true) return [];
    const owner = isGroupOwner(record, record.self);
    return record.members.filter((m) => sameWalletAs(m.wallet, wallet) && Number(record.leaving?.[hex(m.groupKey)] ?? 0) > 0
      && !(record.owner && sameKey(record.owner, m.groupKey)) && (owner || !isGroupAdmin(record, m.groupKey))
      && Number(ackInFlight.get(`${id}.${hex(m.groupKey)}`) ?? 0) < now() - 600)
      .map((m) => [hex(m.groupKey), Number(record.leaving[hex(m.groupKey)])]).sort(([, x], [, y]) => x - y);
  };
  const readAddresses = new Map();

  const refuseUnreadRoom = (record) => {
    if (record?.rosterUnread !== true) return;
    const error = new Error('this device has not read the room\'s roster yet');
    error.code = 'GROUP_ROOM_BEHIND';
    throw error;
  };
  const sharedDoor = (groupId) => {
    const doors = new Map();
    const doorFor = async (at) => {
      const generation = generationForEpochAt(Number(at), boundary);
      if (!doors.has(generation)) doors.set(generation, await doorArgs(at, groupId));
      return doors.get(generation);
    };
    return { doorFor, unrouteAll: () => { for (const args of doors.values()) unroute(args); } };
  };
  const writeConfirmedRoster = async (record, before) => {
    const claim = before ? currentGroupEpoch(before) : null;
    const head = currentGroupEpoch(record);
    if (claim?.speculative !== true || !head || head.speculative === true || Number(head.generation) !== Number(claim.generation)) return record;
    if (!holdsGroupGeneration(record, claim.generation, claim.key) || record.snapshot || !(record.self instanceof Uint8Array) || !isGroupAdmin(record, record.self)) return record;
    try { return await takeSnapshot(record); } catch (error) { note('the new generation\'s roster', error); return records.get(hex(record.groupId)) ?? record; }
  };
  const writeOwedRoster = async (record) => {
    if (record.rosterOwed !== true) return record;
    if (!(record.self instanceof Uint8Array) || !isGroupAdmin(record, record.self) || record.leftAt) return persist({ ...record, rosterOwed: false });
    try {
      const written = await takeSnapshot(record);
      return persist({ ...written, rosterOwed: false });
    } catch (error) { note('a roster owed', error); return records.get(hex(record.groupId)) ?? record; }
  };
  const takeSnapshot = async (record, { claimRoster = false } = {}) => {
    refuseUnreadRoom(record);
    if (!claimRoster && (record.pendingControl ?? []).some((pc) => Number(pc.kind) !== GROUP_KIND.ROSTER)) {
      const inFlight = new Error('a write of this device is not read back yet');
      inFlight.code = 'GROUP_ROOM_BEHIND';
      throw inFlight;
    }
    if (!claimRoster && lastReadClean.get(hex(record.groupId)) !== true) {
      const behind = new Error('the room was not read clean');
      behind.code = 'GROUP_ROOM_BEHIND';
      throw behind;
    }
    const payload = rosterSnapshotPayload(record, { kc: claimRoster });
    const { messages, firstSeq, lastSeq, count, state, route, record: published } = await publishRoster(record, GROUP_KIND.ROSTER, payload, { claimRoster });
    await sendOrLanded(messages, route);
    const snapshot = { epoch: state.epoch, generation: state.generation, admin: record.self, seq: firstSeq, parts: count, at: now(), ...(isGroupOwner(record, record.self) && sealOf(record) ? { sealed: true } : {}),
      ...(claimRoster ? { kc: true } : {}) };
    return persist(notePendingControl(noteGroupSeq({ ...published, snapshot, snapshotApplied: true, admitsSinceSnapshot: 0 }, { ...state, seq: lastSeq }), {
      kind: GROUP_KIND.ROSTER, epoch: state.epoch, generation: state.generation, seq: firstSeq, at: now(),
      revert: { snapshot: snapshotForRevert(record.snapshot), admitsSinceSnapshot: Number(record.admitsSinceSnapshot ?? 0) },
    }));
  };

  const claimWaits = (given) => {
    const headNow = currentGroupEpoch(given);
    return headNow?.speculative === true || pendingGroupRekeys(given).some((r) => Number(r.generation) >= Number(headNow?.generation ?? 0)
      && Number(r.stamp?.[0]) % GROUP_EPOCH_SECONDS === 0 && now() < Number(r.stamp?.[0]) + GROUP_LANE_AHEAD_S);
  };
  const publishRoster = async (given, kind, payload, { doorFor = null, claimRoster = false, ownLeave = false } = {}) => {
    const current = currentGroupEpoch(given);
    const rosterKey = groupRosterKeyFor(given, current.generation);
    if (!rosterKey) throw new Error('this device holds no roster key for the current generation');
    if (!ownLeave && Number(given.rosterCursor ?? 0) < groupEpochFromSeconds(now())) {
      const behind = new Error('the room has not read its roster up to today');
      behind.code = 'GROUP_ROOM_BEHIND';
      throw behind;
    }
    if (!claimRoster && !ownLeave && claimWaits(given)) {
      const waiting = new Error('a key change is waiting to be judged');
      waiting.code = 'GROUP_ROOM_BEHIND';
      throw waiting;
    }
    if (!claimRoster && (kind === GROUP_KIND.ADMIT || kind === GROUP_KIND.ROSTER)
      && pendingGroupRekeyStamps(given).some((r) => Number(r.generation) === Number(current.generation) + 1)) {
      const waiting = new Error('a key change is waiting to be judged');
      waiting.code = 'GROUP_ROOM_BEHIND';
      throw waiting;
    }
    const state = { groupId: given.groupId, key: rosterKey, epoch: current.epoch, generation: current.generation, lane: 'roster' };
    const { record, live } = await withChainFloor(given, state, () => groupRosterBuckets({
      rosterKey, groupId: given.groupId, generation: current.generation, epochs: [current.epoch], adminPublicKeys: [given.self], boundary,
    }), { always: true });
    const memberSeed = await groupMemberSeed({ vaultSeed: identity.vaultSeed, groupId: record.groupId });
    const firstSeq = nextGroupSeq(record, state);
    const args = doorFor ? await doorFor(state.epoch) : await doorArgs(state.epoch, record.groupId);
    let built;
    const sentAt = now();
    try {
      built = await buildGroupPublishMessages({ state, memberSeed, kind, payload, firstSeq, sentAt, ...args, attachStateInit: !live });
    } catch (error) { unroute(args); throw error; }
    return { messages: built.messages, firstSeq, lastSeq: built.lastSeq, count: built.count, wireBytes: built.wireBytes, state, record, route: routeOf(args), sentAt };
  };

  const sendOrLanded = async (messages, route) => {
    try { return await send(messages, route); } catch (error) { if (error?.builtBoc) return { landedMaybe: true }; throw error; }
  };

  const unhexBytes = (text) => Uint8Array.from((String(text).match(/../g) ?? []).map((b) => parseInt(b, 16)));

  const forgetLiftedLanes = async (record, { members = [], rows = [] } = {}) => {
    try {
      const epochs = record.epochs.map((e) => ({ groupId: record.groupId, ...e }));
      const addresses = new Set();
      if (members.length > 0) {
        for (const b of await lane.buckets({ epochs, memberPublicKeys: members, boundary })) addresses.add(lower(b.address));
      }
      for (const key of rows) {
        const [epoch, generation, senderHex] = String(key).split('.');
        const state = epochs.find((e) => Number(e.epoch) === Number(epoch) && Number(e.generation ?? 0) === Number(generation));
        if (!state || !HEX_KEY.test(String(senderHex ?? ''))) continue;
        for (const b of await lane.buckets({ epochs: [state], memberPublicKeys: [unhexBytes(senderHex)], boundary })) addresses.add(lower(b.address));
      }
      if (addresses.size === 0) return record;
      lane.forgetShards?.([...addresses]);
      const seenSeq = { ...(record.seenSeq ?? {}) };
      for (const address of addresses) delete seenSeq[address];
      return { ...record, seenSeq };
    } catch (error) {
      note('forget', error);
      return { ...record, seenSeq: {} };
    }
  };

  const noteWaiting = async (record, candidate, { paid = null } = {}) => {
    let next = noteGroupCandidate(record, { ...candidate, paid }, { at: now() });
    if (next === record && paid !== null) next = noteGroupCandidatePaid(record, candidate.groupKey, paid);
    if (Number(candidate.tokenAt ?? 0) > 0) next = noteGroupCandidateAsked(next, candidate.groupKey, candidate.tokenAt);
    {
      const row = (record.candidates ?? []).find((c) => sameKey(c.groupKey, candidate.groupKey));
      if (row && Number(candidate.tokenAt ?? 0) > 0 && Number(candidate.tokenAt) >= groupCandidateAskedAt(row)) next = noteGroupCandidateHeld(next, candidate.groupKey, candidate);
    }
    if (next === record) return record;
    const id = hex(record.groupId);
    if (requests) {
      try {
        await requests.add(id, serializeGroupCandidate(next.candidates.find((c) => sameKey(c.groupKey, candidate.groupKey)) ?? next.candidates.at(-1)));
        const kept = new Set(next.candidates.map((c) => hex(c.groupKey)));
        for (const held of record.candidates ?? []) {
          if (!kept.has(hex(held.groupKey))) await requests.remove(id, hex(held.groupKey));
        }
      } catch (error) { note('requests', error); }
    }
    return remember(next);
  };

  const ENTRY_RECHECK_FIRST_GAP_S = 30;
  const ENTRY_RECHECK_MAX_GAP_S = 480;
  const entryChecks = new Map();
  const entryCheckId = (record, candidate) => `${hex(record.groupId)}.${hex(candidate.groupKey)}`;
  const entryCheckDue = (record, candidate) => {
    const held = entryChecks.get(entryCheckId(record, candidate));
    return !held || now() - held.at >= Math.min(ENTRY_RECHECK_MAX_GAP_S, ENTRY_RECHECK_FIRST_GAP_S * 2 ** held.n);
  };
  const verifyEntryPayment = async (record, candidate) => {
    if (typeof readEntryPayment !== 'function') return null;
    const ownerWallet = groupOwnerWallet(record);
    if (!ownerWallet || !candidate?.wallet) return null;
    {
      const checkId = entryCheckId(record, candidate);
      const held = entryChecks.get(checkId);
      entryChecks.delete(checkId);
      entryChecks.set(checkId, { at: now(), n: held ? held.n + 1 : 0 });
      while (entryChecks.size > BOOKKEEPING_MAX) entryChecks.delete(entryChecks.keys().next().value);
    }
    try {
      const verdict = await readEntryPayment({
        groupId: record.groupId, groupKey: candidate.groupKey, wallet: candidate.wallet, ownerWallet,
        entryFee: groupEntryFeeIn(record.entryFee), since: groupRemovedAt(record, candidate.groupKey),
      });
      return verdict && typeof verdict === 'object' ? verdict : null;
    } catch (error) {
      note('entry payment', error);
      return null;
    }
  };

  const ENTRY_RECHECK_S = 1800;
  const ENTRY_RECHECK_MAX = 4;
  const entryQuestionOf = (record, candidate) => JSON.stringify([groupEntryFeeIn(record.entryFee), groupOwnerWallet(record), groupRemovedAt(record, candidate.groupKey)]);
  const readEntryVerdicts = async (record) => {
    if (record.leftAt || groupEntryFeeIn(record.entryFee) === null || !isGroupAdmin(record, record.self)) return [];
    const floor = now() - ENTRY_RECHECK_S;
    const due = (record.candidates ?? []).filter((c) => c.paid !== true && Number(c.at ?? 0) >= floor && entryCheckDue(record, c)).slice(-ENTRY_RECHECK_MAX);
    const verdicts = [];
    for (const candidate of due) verdicts.push({ candidate, question: entryQuestionOf(record, candidate), verdict: await verifyEntryPayment(record, candidate) });
    return verdicts;
  };
  const applyEntryVerdicts = async (record, verdicts) => {
    if (verdicts.length === 0 || record.leftAt || groupEntryFeeIn(record.entryFee) === null || !isGroupAdmin(record, record.self)) return record;
    let current = record;
    for (const { candidate, question, verdict } of verdicts) {
      const waiting = (current.candidates ?? []).find((c) => sameKey(c.groupKey, candidate.groupKey));
      if (!waiting || groupMember(current, candidate.groupKey)) continue;
      if (question !== undefined && question !== entryQuestionOf(current, waiting)) continue;
      if (waiting.paid === true && verdict?.paid !== true) continue;
      current = await noteWaiting(current, waiting, { paid: verdict?.paid === true ? true : verdict ? false : null });
    }
    return current;
  };

  const locked = createPerKeyLock();
  let admitUnlocked = null;
  let removeUnlocked = null;

  const askedGeneration = new Map();
  const unreadRotation = new Map();
  const opKey = (groupId) => (groupId instanceof Uint8Array ? hex(groupId) : String(groupId).toLowerCase());
  const refuseMovedGeneration = (groupId, epoch) => {
    const asked = askedGeneration.get(opKey(groupId));
    if (asked === undefined || generationForEpochAt(Number(epoch), boundary) === asked) return;
    const error = new Error('the prices moved between the press and the build: nothing was signed');
    error.code = 'PRICES_MOVED';
    throw error;
  };

  const notLetIn = (record) => typeof record?.invitedBy === 'string' && record.letIn !== true;
  const sameWalletAs = (a, b) => typeof a === 'string' && a.length > 0 && typeof b === 'string' && b.length > 0
    && (typeof walletsMatch === 'function' ? Boolean(walletsMatch(a, b)) : a.toLowerCase() === b.toLowerCase());
  const ownerWord = (held, secret, from) => {
    if (!held || typeof from !== 'string' || from.length === 0) return false;
    if (sameWalletAs(from, groupOwnerWallet(held))) return true;
    const seal = sealIn(secret?.ownerSeal);
    if (!(held.owner instanceof Uint8Array) || !(held.groupId instanceof Uint8Array) || !(seal?.signature instanceof Uint8Array)) return false;
    const wallet = seal.wallet.trim();
    return sameWalletAs(from, wallet) && verifyGroupOwnerSeal({ groupId: held.groupId, ownerKey: held.owner, wallet, signature: seal.signature });
  };
  const HANDOVERS_WAITING_MAX = 8;
  const handoversWaiting = new Map();
  const parkOffer = (groupIdHex, secret, from) => {
    const waiting = handoversWaiting.get(groupIdHex) ?? [];
    if (secret?.admitted !== true && waiting.some((w) => w.from === from && w.secret?.admitted === true)) return;
    handoversWaiting.set(groupIdHex, [...waiting.filter((w) => w.from !== from), { secret, from }].slice(-HANDOVERS_WAITING_MAX));
  };
  const HEX_KEY = /^[0-9a-f]{64}$/i;
  const rosterPrintOf = (record, generation) => groupKeyPrint(record?.groupId, generation, groupRosterKeyFor(record, generation));
  const dayKeyOf = async (record, generation, epoch) => {
    const g = Number(generation);
    const e = Number(epoch);
    if (!Number.isSafeInteger(g) || !Number.isSafeInteger(e) || e < 0) return null;
    let from = null;
    for (const held of record?.epochs ?? []) {
      if (Number(held.generation) !== g || held.speculative === true || !(held.key instanceof Uint8Array)) continue;
      if (Number(held.epoch) === e) return held.key;
      if (Number(held.epoch) < e && (!from || Number(held.epoch) > Number(from.epoch))) from = held;
    }
    const first = record?.rekeyKeys?.[String(g)];
    if (first && HEX_KEY.test(String(first.key)) && Number.isSafeInteger(Number(first.epoch)) && Number(first.epoch) <= e && (!from || Number(first.epoch) > Number(from.epoch))) {
      if (Number(first.epoch) === e) return unhexBytes(String(first.key));
      from = { epoch: Number(first.epoch), key: unhexBytes(String(first.key)) };
    }
    if (!from || e - Number(from.epoch) > GROUP_MAX_RATCHET_STEPS) return null;
    try { return (await groupEpochAt({ groupId: record.groupId, key: from.key, epoch: Number(from.epoch), generation: g }, e)).key; } catch { return null; }
  };
  const refusedDigests = (record) => {
    const next = Number(currentGroupEpoch(record)?.generation ?? 0) + 1;
    return (Array.isArray(record?.controlRows) ? record.controlRows : []).filter((s) => s && s.bad === true && Number(s.kind) === GROUP_KIND.REMOVE
      && Number(s.payload?.generation ?? -1) === next && Array.isArray(s.stamp)).sort((x, y) => (stampBefore(x.stamp, y.stamp) ? -1 : stampBefore(y.stamp, x.stamp) ? 1 : 0))
      .map((s) => groupRowDigest(s.k)).filter(Boolean).slice(0, 8);
  };
  const unjudgedDigests = (record) => {
    const next = Number(currentGroupEpoch(record)?.generation ?? 0) + 1;
    const resolved = new Set(record?.cardRefused ?? []);
    return pendingGroupRekeyStamps(record).filter((r) => Number(r.generation) === next && Array.isArray(r.stamp))
      .sort((x, y) => (stampBefore(x.stamp, y.stamp) ? -1 : stampBefore(y.stamp, x.stamp) ? 1 : 0)).map((r) => groupRowDigest(r.k))
      .filter((d) => d && !resolved.has(d)).slice(0, 8);
  };
  const settledByTrusted = (record, rekey) => {
    const digest = rekey?.k ? groupRowDigest(rekey.k) : null;
    if (digest && (record.cardRefused ?? []).includes(digest)) return true;
    const place = String(rekey?.k ?? '').split('.');
    if (place.length !== 5) return false;
    const [g, epoch, writer, seq] = [Number(place[0]), Number(place[1]), place[2].toLowerCase(), Number(place[3])];
    const read = (lanes) => {
      const at = lanes?.[writer.slice(0, 16)];
      if (!at) return false;
      if (g !== Number(at.g ?? 0)) return g < Number(at.g ?? 0);
      return epoch < Number(at.epoch) || (epoch === Number(at.epoch) && seq <= Number(at.seq));
    };
    if (record.seatSeen && Number(record.seatSeen.g) === g && read(record.seatSeen.lanes)) return true;
    const owner = groupOwnerKey(record);
    const baseWriter = Array.isArray(record.baseAt) ? String(record.baseAt[2] ?? '').toLowerCase() : '';
    const trustedBase = Boolean(baseWriter) && (baseWriter === String(record.invitedBy ?? '').toLowerCase() || (owner instanceof Uint8Array && baseWriter === hex(owner)));
    if (trustedBase && record.baseAsOf && Number(record.baseGeneration ?? -1) === g) {
      return read(Object.fromEntries(Object.entries(record.baseAsOf).map(([lane, at]) => [String(lane).toLowerCase().slice(0, 16), at])));
    }
    return false;
  };
  const GROUP_LEAVE_LOOKBACK_DAYS = 31;
  const withdrawnSeen = new Map();
  const leftSince = async (record, groupKey, since, heldGeneration = null) => {
    const seen = `${hex(record.groupId)}.${hex(groupKey)}.${Number(since) || 0}`;
    if (withdrawnSeen.has(seen)) return withdrawnSeen.get(seen);
    const today = groupEpochFromSeconds(now());
    const from = Math.max(groupEpochFromSeconds(Math.max(0, Number(since) || 0)), today - GROUP_LEAVE_LOOKBACK_DAYS);
    const own = heldGeneration === null || heldGeneration === undefined ? null : Number(heldGeneration);
    const partial = new Set();
    let failed = false;
    const rows = [];
    for (const { generation, first } of groupLeaveReadGenerations(record, from, own)) {
      const rosterKey = groupRosterKeyFor(record, generation);
      if (!rosterKey) continue;
      const epochs = [];
      for (let epoch = first; epoch <= today; epoch += 1) epochs.push(epoch);
      if (epochs.length === 0) continue;
      try {
        rows.push(...((await lane.readRoster({
          rosterKey, groupId: record.groupId, generation, epochs, adminPublicKeys: [groupKey], knownSeqOf: () => 0, fullWalk: true, boundary,
          onShardGap: (address) => partial.add(lower(address)), onShardFailed: () => { failed = true; },
        })) ?? []));
      } catch (error) { note('a leave since the request', error); failed = true; }
      if (failed) break;
    }
    if (failed) {
      const behind = new Error('the lane of the person asking could not be read');
      behind.code = 'GROUP_ROOM_BEHIND';
      throw behind;
    }
    const left = rows.filter((row) => !partial.has(lower(row.address ?? '')) && Number(row.kind) === GROUP_KIND.LEAVE
      && row.senderGroupKey instanceof Uint8Array && sameKey(row.senderGroupKey, groupKey)
      && row.payload?.groupKey instanceof Uint8Array && sameKey(row.payload.groupKey, groupKey) && Number(row.createdAt ?? row.sentAt ?? 0) >= Number(since))
      .reduce((latest, row) => Math.max(latest, Number(row.createdAt ?? row.sentAt ?? 0)), 0);
    if (left > 0) { withdrawnSeen.set(seen, left); if (withdrawnSeen.size > 4_096) withdrawnSeen.delete(withdrawnSeen.keys().next().value); }
    return left;
  };
  const dayPrintOf = async (record, generation, epoch) => {
    const key = await dayKeyOf(record, generation, epoch);
    return key ? groupDayPrint(record.groupId, generation, groupRosterKeyFor(record, generation), epoch, key) : null;
  };
  const cardKeyHeld = async (record, secret) => {
    if (!HEX_KEY.test(String(secret?.rosterKey ?? '')) || !HEX_KEY.test(String(secret?.key ?? ''))) return false;
    const g = Number(secret.generation);
    let day = Number(secret.epoch);
    let key = unhexBytes(secret.key);
    const earliest = (record.epochs ?? []).filter((x) => Number(x.generation) === g && x.speculative !== true).reduce((low, x) => Math.min(low, Number(x.epoch)), Number.POSITIVE_INFINITY);
    if (Number.isSafeInteger(day) && Number.isFinite(earliest) && earliest > day) {
      if (earliest - day > GROUP_MAX_RATCHET_STEPS) return false;
      try { key = (await groupEpochAt({ groupId: record.groupId, key, epoch: day, generation: g }, earliest)).key; } catch { return false; }
      day = earliest;
    }
    const print = groupDayPrint(record.groupId, g, unhexBytes(secret.rosterKey), day, key);
    return print !== null && print === await dayPrintOf(record, g, day);
  };
  const answerOnTheKey = async (record, candidate, invite = matchPendingGroupInvite(record, candidate)) => {
    const headGeneration = Number(currentGroupEpoch(record)?.generation ?? 0);
    const heldGeneration = Number.isSafeInteger(candidate?.heldGeneration) ? candidate.heldGeneration : null;
    if (heldGeneration === null) return !(invite && pendingInviteBehind(invite, headGeneration) !== null);
    if (heldGeneration !== headGeneration) return false;
    const refused = new Set(refusedDigests(record));
    if ((Array.isArray(candidate.unjudged) ? candidate.unjudged : []).some((d) => refused.has(d))) return false;
    const heldPrint = typeof candidate.heldKey === 'string' && /^[0-9a-f]{32}$/.test(candidate.heldKey) ? candidate.heldKey : null;
    if (heldPrint === null || !Number.isSafeInteger(candidate.heldEpoch)) return true;
    const day = await dayPrintOf(record, headGeneration, candidate.heldEpoch);
    if (day === null) return Boolean(invite) && Number(invite.generation) === headGeneration && Number(invite.epoch) === candidate.heldEpoch && invite.dp === heldPrint;
    return heldPrint === day;
  };
  const freshInviteWaits = (record, invite) => {
    const head = currentGroupEpoch(record);
    return invite?.re === true && Number(invite.generation) === Number(head?.generation ?? 0) && (invite.print ?? null) === rosterPrintOf(record, Number(head?.generation ?? 0));
  };
  const noteLetIn = (record, { clean = true } = {}) => {
    if (!clean || !notLetIn(record) || !(record.self instanceof Uint8Array) || !groupMember(record, record.self)) return record;
    const waiting = pendingGroupRekeyStamps(record);
    const late = (generation, stamp) => !Array.isArray(stamp)
      || waiting.some((r) => Number(r.generation) === Number(generation) + 1 && Array.isArray(r.stamp) && stampBefore(r.stamp, stamp));
    const base = record.baseSeated && Array.isArray(record.baseSeated.stamp) ? record.baseSeated : null;
    return groupSeatedInTime(record, hex(record.self), late) || (base !== null && !late(Number(base.generation ?? 0), base.stamp)) ? { ...record, letIn: true } : record;
  };
  const cardMoment = (secret) => (Number.isSafeInteger(Number(secret?.at)) && Number(secret.at) > 0 ? Math.min(Number(secret.at), now()) : 0);
  const freshTaken = new Map();
  const GROUP_FRESH_UNPRESSED_MAX = 4;
  const readsNoOwner = (held) => (groupRootKeys(held) ? !(held.admins ?? []).some((a) => typeof groupMember(held, a)?.wallet === 'string' && groupMember(held, a).wallet)
    : !(held.owner instanceof Uint8Array));
  const pressedAnew = (held, secret, from, pressed) => {
    if (pressed !== true || secret?.admitted === true) return false;
    if (readsNoOwner(held) || Number(secret?.generation) > Number(currentGroupEpoch(held)?.generation ?? -1)) return true;
    return Boolean(groupAdminByWallet(held, from, walletsMatch))
      && typeof held.invitedFrom === 'string' && !groupAdminByWallet(held, held.invitedFrom, walletsMatch);
  };
  const freshInviteReplaces = async (held, secret, from, pressed) => {
    if (!held || held.leftAt || !notLetIn(held) || secret?.fromBackup === true) return false;
    if (!(sameWalletAs(from, held.invitedFrom) || ownerWord(held, secret, from) || pressedAnew(held, secret, from, pressed))) return false;
    if (secret?.admitted === true) return Number(secret.generation) > Number(currentGroupEpoch(held)?.generation ?? -1);
    if (!(cardMoment(secret) > Number(held.cardAt ?? 0))
      && !(pressed === true && readsNoOwner(held) && !sameWalletAs(from, held.invitedFrom))) return false;
    const selfHex = held.self instanceof Uint8Array ? hex(held.self) : '';
    if (pressed !== true && !(selfHex && secret.for === selfHex && Number(freshTaken.get(hex(held.groupId)) ?? 0) < GROUP_FRESH_UNPRESSED_MAX)) return false;
    return !(await cardKeyHeld(held, secret)) || (pressed === true && Boolean(groupMember(held, held.self)));
  };
  const ownerCardReplaces = async (held, secret, from, pressed) => {
    if (!held || held.leftAt || notLetIn(held) || pressed !== true || secret?.admitted === true || secret?.fromBackup === true) return false;
    if (!ownerWord(held, secret, from) || !(cardMoment(secret) > Number(held.cardAt ?? 0))) return false;
    const head = currentGroupEpoch(held);
    const shown = Boolean(head) && (held.epochs ?? []).some((e) => Number(e.generation) === Number(head.generation) && e.speculative !== true && Array.isArray(e.stamp));
    if (head && Number(secret.generation) < Number(head.generation) && shown) return false;
    return !(await cardKeyHeld(held, secret));
  };
  const baseCardReplaces = (held, secret, pressed) => pressed === true && secret?.fromBackup !== true && held.awaitingBase === true && !Array.isArray(held.baseAt)
    && typeof secret?.snapshot?.admin === 'string' && isGroupAdmin(held, unhexBytes(secret.snapshot.admin));
  const cardReplaces = async (held, secret, from, pressed) => Boolean(held) && !held.leftAt
    && (notLetIn(held) ? freshInviteReplaces(held, secret, from, pressed) : ((await ownerCardReplaces(held, secret, from, pressed)) || baseCardReplaces(held, secret, pressed)));
  const takeNewerGeneration = (groupIdHex, secret, from) => locked(groupIdHex, async () => {
    const held = records.get(groupIdHex);
    if (!held || held.leftAt) return held ?? null;
    const generation = Number(secret?.generation);
    const head = currentGroupEpoch(held);
    if (!Number.isSafeInteger(generation) || generation < 0 || (head && generation <= Number(head.generation))) return held;
    let offer;
    try {
      if (!HEX_KEY.test(String(secret.key ?? ''))) throw new RangeError('the handed day key is not a key');
      if (!HEX_KEY.test(String(secret.rosterKey ?? ''))) throw new RangeError('a newer generation comes with its roster key, or it cannot be read');
      const epoch = Number(secret.epoch);
      if (!Number.isSafeInteger(epoch) || epoch < 0) throw new RangeError('the handed key names no day');
      let snapshot = null;
      if (secret.snapshot) {
        const admin = HEX_KEY.test(String(secret.snapshot.admin ?? '')) ? unhexBytes(secret.snapshot.admin) : null;
        if (!admin || !isValidGroupKey(admin)) throw new RangeError('the handed key points at a snapshot of no valid admin');
        snapshot = {
          epoch: Number(secret.snapshot.epoch), generation: Number(secret.snapshot.generation), admin,
          seq: Number(secret.snapshot.seq), parts: Number(secret.snapshot.parts), at: 0,
        };
        if (!Number.isSafeInteger(snapshot.epoch) || snapshot.epoch > groupEpochFromSeconds(now()) + 1) snapshot = null;
      }
      offer = { generation, epoch, key: unhexBytes(secret.key), rosterKey: unhexBytes(secret.rosterKey), snapshot };
    } catch (error) {
      note('handover', error);
      return held;
    }
    if (held.snapshotApplied === false || held.members.length === 0) {
      parkOffer(groupIdHex, secret, from);
      return held;
    }
    const owner = groupOwnerKey(held);
    const fromOwner = Boolean(owner) && ownerWord(held, secret, from);
    const giver = fromOwner ? groupMember(held, owner) : groupAdminByWallet(held, from, walletsMatch);
    if (!giver) {
      note('handover', new Error(`generation ${generation} was offered by somebody who is not an admin of the room`));
      return held;
    }
    const park = () => {
      parkOffer(groupIdHex, secret, from);
      return held;
    };
    const links = [{ generation, epoch: offer.epoch, key: offer.key },
      ...(Array.isArray(secret.chain) ? secret.chain : []).filter((l) => HEX_KEY.test(String(l?.key ?? '')) && Number.isSafeInteger(Number(l?.generation)) && Number.isSafeInteger(Number(l?.epoch)))
        .map((l) => ({ generation: Number(l.generation), epoch: Number(l.epoch), key: unhexBytes(l.key) }))];
    const headGeneration = Number(head?.generation ?? -1);
    const nextChange = pendingGroupRekeys(held).filter((r) => Number(r.generation) === headGeneration + 1).sort((x, y) => (stampBefore(x.stamp, y.stamp) ? -1 : 1));
    const earliestOnly = notLetIn(held);
    const caughtUp = Number(held.rosterCursor ?? 0) >= groupEpochFromSeconds(now()) && lastReadClean.get(groupIdHex) === true;
    for (const rekey of nextChange) {
      const link = links.find((l) => l.generation === Number(rekey.generation) && l.epoch === Number(rekey.epoch));
      if (!link) { if (earliestOnly) break; continue; }
      const verdict = await judgeRekey(held, rekey, link.key, { ready: caughtUp, handed: true });
      if (verdict.state === 'wait') return park();
      if (verdict.state === 'bad' || (verdict.legacy && !fromOwner)) {
        note('handover', new Error(`generation ${rekey.generation} was handed with a key its change does not carry`));
        if (verdict.rule) return persist(refuseRekey(held, rekey, null));
        if (earliestOnly) break;
        continue;
      }
      const rosterKey = await groupRosterKey({ key: link.key, groupId: held.groupId, generation: link.generation });
      const taken = noteGroupRekeyKey(catchUpGroupGeneration(held, {
        generation: link.generation, epoch: link.epoch, key: link.key, rosterKey, stamp: rekey.stamp ?? null, snapshot: null,
      }), link.generation, link.key, link.epoch);
      const stored = await persist(settleGroupRekeyEnvelopes(taken));
      if (generation > link.generation) park();
      return stored;
    }
    if (fromOwner) return persist(catchUpGroupGeneration(held, offer));
    return park();
  });
  const memberSeeds = new Map();
  const seedOf = async (groupId) => {
    const id = hex(groupId instanceof Uint8Array ? groupId : unhexBytes(String(groupId)));
    if (!memberSeeds.has(id)) memberSeeds.set(id, await groupMemberSeed({ vaultSeed: identity.vaultSeed, groupId: groupId instanceof Uint8Array ? groupId : unhexBytes(String(groupId)) }));
    return memberSeeds.get(id);
  };
  const seatIndex = new WeakMap();
  const seatedHere = (record, id) => {
    const seats = record.members ?? [];
    let index = seatIndex.get(seats);
    if (!index) { index = new Set(seats.map((m) => hex(m.groupKey))); seatIndex.set(seats, index); }
    return index.has(id);
  };
  const requestSpent = (record, groupKey, askedAt, invite = null) => {
    const id = hex(groupKey);
    if (seatedHere(record, id)) return !(Number(record.leaving?.[id] ?? 0) > 0 && askedAt > Number(record.leaving[id]));
    if (!(askedAt > 0)) return false;
    if (askedAt <= Number(record.withdrawnAt?.[id] ?? 0)) return true;
    const removedAt = Number(record.removals?.[id] ?? 0);
    const spentAt = Math.max(Number(groupAdmittedAt(record, groupKey, { seated: false }) ?? 0), removedAt);
    if (spentAt > 0 && spentAt >= askedAt) return true;
    const wentAt = Math.max(Number(record.goneAt?.[id] ?? 0), removedAt);
    return !invite && now() - askedAt > GROUP_JOIN_REQUEST_FRESH_S && wentAt >= askedAt;
  };
  const admittedOrRemovedSince = (record, groupKey, moment) => moment > 0 && !seatedHere(record, hex(groupKey))
    && Math.max(Number(groupAdmittedAt(record, groupKey, { seated: false }) ?? 0), Number(record.removals?.[hex(groupKey)] ?? 0)) >= moment;
  const settleRequest = (record, c) => {
    const invite = matchPendingGroupInvite(record, c);
    if (requestSpent(record, c.groupKey, groupCandidateAskedAt(c), invite)) return null;
    const again = Number(c.againAt ?? 0);
    if (!(again > 0) || !admittedOrRemovedSince(record, c.groupKey, groupCandidateAnsweredFor(c))) return c;
    const { againAt: _again, declined: _declined, ...fresh } = c;
    return { ...fresh, tokenAt: again, paid: null, at: now() };
  };
  const parkedBackoff = new Map();
  const cleanReads = new Map();
  const lastReadClean = new Map();
  const adminsWritten = new Map();
  const admitParked = async (groupIdHex) => {
    const parked = (record) => (record.candidates ?? []).filter((c) => c.declined !== true && Boolean(matchPendingGroupInvite(record, c))
      && !requestSpent(record, c.groupKey, groupCandidateAskedAt(c), matchPendingGroupInvite(record, c))
      && !(Number(record.removals?.[hex(c.groupKey)] ?? 0) >= Math.max(Number(c.at ?? 0), Number(matchPendingGroupInvite(record, c)?.at ?? 0))) && !groupMember(record, c.groupKey)
      && isValidGroupKey(c.groupKey) && groupMemberKeysWrappable(c));
    const ready = (record) => Boolean(record) && !record.leftAt && record.self instanceof Uint8Array && isGroupAdmin(record, record.self)
      && Number(record.rosterCursor ?? 0) >= groupEpochFromSeconds(now()) && !claimWaits(record)
      && !pendingGroupRekeyStamps(record).some((r) => Number(r.generation) === Number(currentGroupEpoch(record)?.generation ?? 0) + 1);
    const held = records.get(groupIdHex);
    const backoff = parkedBackoff.get(groupIdHex);
    if (backoff && now() < backoff.notBefore) return;
    if (!ready(held) || parked(held).length === 0) return;
    await locked(groupIdHex, async () => {
      const record = records.get(groupIdHex);
      if (!ready(record)) return;
      const due = [];
      for (const c of parked(record)) if (await answerOnTheKey(record, c) || !freshInviteWaits(record, matchPendingGroupInvite(record, c))) due.push(c);
      if (due.length === 0) return;
      try {
        let next = await admitUnlocked(groupIdHex, due);
        for (const c of due) {
          if (!groupMember(next, c.groupKey)) continue;
          const invite = matchPendingGroupInvite(next, c);
          if (invite) next = clearPendingGroupInvite(next, invite);
        }
        await persist(next);
        parkedBackoff.delete(groupIdHex);
      } catch (error) {
        const count = (parkedBackoff.get(groupIdHex)?.count ?? 0) + 1;
        parkedBackoff.set(groupIdHex, { count, notBefore: now() + Math.min(3_600, 60 * 2 ** Math.min(count - 1, 16)) });
        note('auto-admit', error);
      }
    });
  };

  const pairsOf = (record) => {
    const seats = new Map();
    for (const m of record.members ?? []) {
      if (m?.groupKey instanceof Uint8Array && m.x25519PublicKey instanceof Uint8Array && m.mlKem768PublicKey instanceof Uint8Array) seats.set(hex(m.groupKey), m);
    }
    const kept = record.controlKeys ?? {};
    return (id) => {
      const seat = seats.get(id);
      if (seat) return seat;
      const pair = kept[id];
      if (!pair || !HEX_KEY.test(String(pair.x ?? '')) || !/^[0-9a-f]+$/i.test(String(pair.k ?? ''))) return null;
      return { x25519PublicKey: unhexBytes(pair.x), mlKem768PublicKey: unhexBytes(pair.k) };
    };
  };

  const GROUP_REKEY_CHECKED_FROM = 1_796_083_200;
  const verifiedRekeys = new Map();
  const judgeRekey = async (record, rekey, key, { ready, openFailed = false, handed = false }) => {
    const owner = groupOwnerKey(record);
    const byOwner = !owner || (rekey.sender instanceof Uint8Array && sameKey(rekey.sender, owner));
    const envelope = rekey.envelope;
    const magic = envelope instanceof Uint8Array && envelope.length >= 44 ? String.fromCharCode(envelope[0], envelope[1], envelope[2], envelope[3]) : '';
    const count = magic ? (envelope[8] * 2 ** 24) + (envelope[9] << 16) + (envelope[10] << 8) + envelope[11] : -1;
    const framed = (magic === 'PGR1' && envelope.length === groupRekeyEnvelopeBytes(count)) || (magic === 'PGR2' && groupRekeyEnvelopeRecipients(envelope) !== null);
    if (!framed) return { state: 'bad', rule: true };
    const need = Array.isArray(rekey.need) ? rekey.need : groupRekeyNeed(record, { victim: rekey.victim });
    const selfHex = record.self instanceof Uint8Array ? hex(record.self) : '';
    let named;
    try {
      const asked = [...new Set([...need, ...(selfHex ? [selfHex] : [])])].map(unhexBytes);
      named = await groupRekeyEnvelopeNames({ groupId: record.groupId, envelope, memberGroupKeys: [...asked, ...(rekey.victim instanceof Uint8Array ? [rekey.victim] : []), ...(owner ? [owner] : [])] });
    } catch (error) { note('rekey', error); return { state: 'wait' }; }
    if (rekey.victim instanceof Uint8Array && named.has(hex(rekey.victim))) return { state: 'bad', rule: true };
    if (!ready) return { state: 'wait' };
    const orderedAt = Number(rekey.stamp?.[0] ?? NaN);
    if (Number.isFinite(orderedAt) && orderedAt % GROUP_EPOCH_SECONDS === 0 && now() < orderedAt + GROUP_LANE_AHEAD_S) return { state: 'wait', midnight: true };
    if (pendingGroupRekeyStamps(record).some((r) => Number(r.generation) === Number(rekey.generation) && r.k !== rekey.k && stampBefore(r.stamp, rekey.stamp)
      && Number(r.stamp?.[0]) % GROUP_EPOCH_SECONDS === 0 && now() < Number(r.stamp?.[0]) + GROUP_LANE_AHEAD_S)) return { state: 'wait', midnight: true };
    const missing = need.filter((id) => !named.has(id));
    const offListOwn = !handed && Boolean(selfHex) && !need.includes(selfHex);
    if (key && magic === 'PGR1') {
      let shape;
      try { shape = await verifyGroupRekeyEnvelope({ groupId: record.groupId, envelope, newKey: key, pairOf: () => null, only: new Set() }); } catch { shape = null; }
      if (shape?.legacy && offListOwn && !byOwner) return { state: 'wait', leftOut: true };
      if (shape?.legacy) {
        const early = Number(rekey.stamp?.[0] ?? Number.POSITIVE_INFINITY) < GROUP_REKEY_CHECKED_FROM;
        const ownerNamed = !owner || named.has(hex(owner)) || need.indexOf(hex(owner)) === -1;
        return (byOwner || early) && ownerNamed ? { state: 'ok', legacy: true } : { state: 'bad', rule: !handed, legacy: true };
      }
    }
    if (missing.length > 0) return { state: 'bad', rule: true, missing };
    if (!key) {
      if (openFailed && need.includes(selfHex)) return { state: 'bad', rule: true };
      return { state: 'wait', leftOut: true };
    }
    const memo = `${rekey.k ?? ''}:${hex(key)}:${need.join('')}`;
    let verdict = verifiedRekeys.get(memo);
    if (!verdict) {
      try {
        verdict = await verifyGroupRekeyEnvelope({ groupId: record.groupId, envelope, newKey: key, pairOf: pairsOf(record), only: new Set(need) });
      } catch (error) {
        note('rekey', error);
        return { state: 'wait' };
      }
      if (verifiedRekeys.size >= 64) verifiedRekeys.delete(verifiedRekeys.keys().next().value);
      verifiedRekeys.set(memo, verdict);
    }
    if (verdict.legacy && offListOwn && !byOwner) return { state: 'wait', leftOut: true };
    if (verdict.legacy) {
      const early = Number(rekey.stamp?.[0] ?? Number.POSITIVE_INFINITY) < GROUP_REKEY_CHECKED_FROM;
      return byOwner || early ? { state: 'ok', legacy: true } : { state: 'bad', rule: !handed, legacy: true };
    }
    if (verdict.ok === false) return offListOwn ? { state: 'wait', leftOut: true } : { state: 'bad', rule: !handed, leftOut: !need.includes(selfHex) };
    return { state: 'ok' };
  };

  const refuseRekey = (record, rekey, opened) => {
    let next = rekey.k ? markGroupRekeyBad(record, rekey.k) : record;
    const own = Boolean(opened) && groupGenerationClaim(next, opened.generation, opened.key) === 'speculative';
    if (own) next = dropGroupGeneration(next, opened.generation, opened.key);
    if (own && rekey.victim instanceof Uint8Array && !groupMember(next, rekey.victim) && !(next.recutDone ?? []).includes(hex(rekey.victim))
      && Number(next.recutTries?.[hex(rekey.victim)] ?? 0) < RECUT_TRIES) {
      next = { ...next, recut: [...new Set([...(next.recut ?? []), hex(rekey.victim)])].slice(-16) };
    }
    const told = next.keyChangeRefused;
    if (rekey.sender instanceof Uint8Array && next.self instanceof Uint8Array && isGroupAdmin(next, next.self)
      && !(told && told.by === hex(rekey.sender) && Number(told.generation) === Number(rekey.generation))) {
      next = { ...next, keyChangeRefused: { by: hex(rekey.sender), generation: Number(rekey.generation), at: now(), ...(own ? { own: true } : {}) } };
    }
    return next;
  };

  const oweLeftOut = async (record, rekey, key) => {
    if (!(record.self instanceof Uint8Array) || !(rekey.envelope instanceof Uint8Array)) return record;
    const here = new Set(record.admittedHere ?? []);
    if (here.size === 0) return record;
    const after = Number(rekey.stamp?.[0] ?? 0);
    const mine = new Set();
    for (const e of record.controlLog ?? []) {
      if (Number(e.kind) !== GROUP_KIND.ADMIT || !(Number(e.stamp?.[0] ?? 0) > after) || Number(e.generation ?? 0) >= Number(rekey.generation)) continue;
      for (const m of e.members ?? []) { const id = String(m?.groupKey ?? '').toLowerCase(); if (here.has(id)) mine.add(id); }
    }
    const asked = record.members.filter((m) => mine.has(hex(m.groupKey)) && !sameKey(m.groupKey, record.self));
    if (asked.length === 0) return record;
    let named;
    try {
      const verdict = key instanceof Uint8Array
        ? await verifyGroupRekeyEnvelope({ groupId: record.groupId, envelope: rekey.envelope, newKey: key, pairOf: pairsOf(record), only: new Set(asked.map((m) => hex(m.groupKey))) })
        : null;
      named = verdict && !verdict.legacy ? verdict.valid : await groupRekeyEnvelopeNames({ groupId: record.groupId, envelope: rekey.envelope, memberGroupKeys: asked.map((m) => m.groupKey) });
    } catch (error) { note('rekey', error); return record; }
    const left = asked.filter((m) => !named.has(hex(m.groupKey)));
    return left.length === 0 ? record : noteGroupAccessOwed(record, left.map((m) => ({ ...m, since: Number(rekey.epoch) })), now());
  };


  const RECUT_TRIES = 1;
  const recutRefused = async (record) => {
    const due = (record.recut ?? []).filter((v) => !(record.recutDone ?? []).includes(v));
    if (due.length === 0) return (record.recut ?? []).length > 0 ? persist({ ...record, recut: [] }) : record;
    let next = record;
    for (const victimHex of due) {
      const tries = Number(next.recutTries?.[victimHex] ?? 0) + 1;
      let written = false;
      if (!next.leftAt && isGroupAdmin(next, next.self) && !groupMember(next, unhexBytes(victimHex))) {
        try { next = await removeUnlocked(hex(next.groupId), unhexBytes(victimHex), { cutReading: true }); written = true; } catch (error) {
          note('rekey again', error);
          if (error?.code === 'GROUP_ROOM_BEHIND') continue;
        }
      } else written = true;
      next = records.get(hex(next.groupId)) ?? next;
      const spent = tries >= RECUT_TRIES;
      next = await persist({
        ...next,
        recut: written || spent ? (next.recut ?? []).filter((v) => v !== victimHex) : (next.recut ?? []),
        recutDone: spent ? [...(next.recutDone ?? []), victimHex].slice(-16) : (next.recutDone ?? []),
        recutTries: { ...(next.recutTries ?? {}), [victimHex]: tries },
      });
    }
    return next;
  };


  const retryWaitingHandovers = async (groupIdHex) => {
    const held = records.get(groupIdHex);
    if (!held || held.snapshotApplied === false || held.members.length === 0) return;
    const offers = [...(handoversWaiting.get(groupIdHex) ?? [])].sort((a, b) => Number(b.secret.generation) - Number(a.secret.generation));
    handoversWaiting.delete(groupIdHex);
    for (const { secret, from } of offers) {
      const before = records.get(groupIdHex);
      const after = await takeNewerGeneration(groupIdHex, secret, from);
      if (after === before) continue;
      if (after && notLetIn(after) && secret?.admitted !== true && Number(currentGroupEpoch(after)?.generation ?? 0) > Number(currentGroupEpoch(before)?.generation ?? 0)) nudgeKeyTaken(groupIdHex, from);
      break;
    }
  };

  const republishLostRekeys = async (record, pendingBefore = record.pendingControl ?? [], { defer = false, hold = false } = {}) => {
    const lost = record.generationLost ?? [];
    const retry = record.lostRetry ?? [];
    if (lost.length === 0 && retry.length === 0) return record;
    const lostRekeys = (pendingBefore ?? []).filter((e) => e.kind === GROUP_KIND.REMOVE && e.rekey
      && lost.some((l) => Number(l.generation) === Number(e.rekey.generation) && hex(l.key) === String(e.rekey.key)));
    const selfHexOwn = record.self instanceof Uint8Array ? hex(record.self) : '';
    const admittedLast = (v) => (record.controlLog ?? []).filter((e) => Number(e.kind) === GROUP_KIND.ADMIT
      && (e.members ?? []).some((m) => String(m?.groupKey ?? '').toLowerCase() === v)).map((e) => e.stamp).reduce((x, y) => (x === null || stampBefore(x, y) ? y : x), null);
    const removedByOther = (v) => {
      const since = admittedLast(v);
      return (record.controlLog ?? []).some((e) => Number(e.kind) === GROUP_KIND.REMOVE && e.sender !== selfHexOwn && e.writeDown !== true
        && (e.keys ?? []).map((k) => String(k).toLowerCase()).includes(v) && (since === null || stampBefore(since, e.stamp)));
    };
    const stillOwed = (v) => Boolean(groupMember(record, unhexBytes(v))) || !removedByOther(v);
    const remadeToday = (v) => Number(record.remadeAt?.[v] ?? 0) > now() - 86_400;
    const ownLate = (Array.isArray(record.controlRows) ? record.controlRows : []).filter((s) => s && s.sender === selfHexOwn && Number(s.kind) === GROUP_KIND.REMOVE
      && s.rekey === true && lost.some((l) => Number(l.generation) === Number(s.payload?.generation)))
      .map((s) => String(s.payload?.groupKey?.$h ?? '').toLowerCase()).filter((v) => /^[0-9a-f]{64}$/.test(v) && stillOwed(v));
    const seatedSince = (v, at) => {
      const seat = groupMember(record, unhexBytes(v));
      if (!seat) return false;
      const x = seat.x25519PublicKey instanceof Uint8Array ? hex(seat.x25519PublicKey) : null;
      const k = seat.mlKem768PublicKey instanceof Uint8Array ? hex(seat.mlKem768PublicKey) : null;
      return (record.controlLog ?? []).some((e) => Number(e.kind) === GROUP_KIND.ADMIT && Number(e.stamp?.[0] ?? 0) > Number(at)
        && (e.members ?? []).some((m) => String(m?.groupKey ?? '').toLowerCase() === v
          && (!x || !k || (String(m?.x ?? '').toLowerCase() === x && String(m?.k ?? '').toLowerCase() === k))));
    };
    const retryDue = retry.filter(([victimHex, at]) => stillOwed(String(victimHex).toLowerCase())
      && !(Number(at) > 0 && seatedSince(String(victimHex).toLowerCase(), at)))
      .map(([victimHex]) => victimHex);
    const lostDue = lostRekeys.map((e) => e.victim?.groupKey).filter(Boolean).map((v) => String(v).toLowerCase()).filter((v) => stillOwed(v));
    const owed = [...new Set([...lostDue, ...retryDue, ...ownLate])].map((v) => String(v).toLowerCase());
    const victims = owed.filter((v) => !remadeToday(v));
    const kept = new Map(retry.map(([v, at, deferred]) => [String(v).toLowerCase(), { at: Number(at), deferred: Number(deferred ?? 0) }]));
    const deferredNow = defer ? victims.filter((v) => Number(kept.get(v)?.deferred ?? 0) < GROUP_REMAKE_DEFERS) : (hold ? victims : []);
    const unmade = [...owed.filter((v) => remadeToday(v)), ...(defer ? victims.filter((v) => !deferredNow.includes(v)) : [])];
    const deferredRows = deferredNow.map((v) => [v, Number(kept.get(v)?.at ?? 0) > 0 ? Number(kept.get(v).at) : now(),
      defer ? Number(kept.get(v)?.deferred ?? 0) + 1 : Math.max(1, Number(kept.get(v)?.deferred ?? 0))]);
    let next = await persist({
      ...record, generationLost: [], lostRetry: deferredRows.slice(-16), pendingControl: (record.pendingControl ?? []).filter((e) => !lostRekeys.includes(e)),
      ...(unmade.length > 0 ? { lastControlFailure: { kind: GROUP_KIND.REMOVE, at: now(), refused: true, notRemade: true } } : {}),
    });
    const again = [];
    const made = [];
    for (const victimHex of (defer || hold) ? [] : victims) {
      try {
        next = await removeUnlocked(hex(next.groupId), unhexBytes(victimHex), { cutReading: true });
        made.push(victimHex);
      } catch (error) {
        note('rekey again', error);
        if (error?.code === 'GROUP_ROOM_BEHIND') again.push([victimHex, now()]);
      }
    }
    if (again.length > 0 || made.length > 0) {
      const current = records.get(hex(next.groupId)) ?? next;
      const remadeAt = { ...(current.remadeAt ?? {}) };
      for (const v of made) { delete remadeAt[v]; remadeAt[v] = now(); }
      for (const id of Object.keys(remadeAt).slice(0, Math.max(0, Object.keys(remadeAt).length - 16))) delete remadeAt[id];
      next = await persist({ ...current, remadeAt, ...(again.length > 0 ? { lostRetry: [...deferredRows, ...again].slice(-16) } : {}) });
    }
    return records.get(hex(next.groupId)) ?? next;
  };

  const passLocked = createPerKeyLock();
  const NOT_READ = 'this pass did not read the lane';
  const lower = (address) => String(address).toLowerCase();
  const textOf = (value) => (value instanceof Uint8Array ? hex(value) : String(value ?? ''));
  const asStatesMap = (v) => (v instanceof Map ? v : new Map(Object.entries(v ?? {})));
  const heldKeyOf = (record) => `${record.epochs.map((e) => `${e.epoch}.${e.generation}`).join(',')}|${record.members.length}`;
  const WHOLE_FIELDS = ['name', 'entryFee', 'avatar', 'admins', 'owner'];
  const keyHexOf = (key) => (key instanceof Uint8Array ? hex(key) : String(key ?? '').toLowerCase());
  const wholeText = (record, field) => {
    switch (field) {
      case 'admins': return (record.admins ?? []).map(keyHexOf).sort().join(',');
      case 'owner': return record.owner ? keyHexOf(record.owner) : '';
      case 'avatar': return JSON.stringify(record.avatar ?? null);
      default: return String(record[field] ?? '');
    }
  };
  const keepPendingOwnWrites = (start, folded) => {
    const stillPending = new Set(folded.pendingControl ?? []);
    const seatedIn = (record, keyHex) => record.members.some((m) => hex(m.groupKey) === keyHex);
    const outranked = (entry, about) => (folded.controlLog ?? []).some((e) => Number(e.stamp?.[0] ?? 0) > Number(entry.at ?? 0) && about(e));
    const names = (e, keyHex) => (e.keys ?? []).some((k) => String(k).toLowerCase() === keyHex)
      || (e.members ?? []).some((m) => String(m?.groupKey ?? '').toLowerCase() === keyHex);
    let next = folded;
    for (const entry of start.pendingControl ?? []) {
      if (!stillPending.has(entry)) continue;
      const revert = entry.revert ?? {};
      for (const field of WHOLE_FIELDS) {
        if (!(field in revert) || wholeText(next, field) === wholeText(start, field)) continue;
        const kind = field === 'admins' || field === 'owner' ? GROUP_KIND.ADMIN : GROUP_KIND.PROFILE;
        if (outranked(entry, (e) => e.kind === kind && (kind === GROUP_KIND.ADMIN || field in (e.profile ?? {})))) continue;
        next = { ...next, [field]: start[field] };
      }
      if ('muted' in revert) {
        const before = new Set((revert.muted ?? []).map(keyHexOf));
        const after = new Set(String(entry.applied?.muted ?? '').split(',').filter(Boolean));
        const fresh = (k) => !outranked(entry, (e) => e.kind === GROUP_KIND.MUTE && names(e, k));
        const lifted = [...before].filter((k) => !after.has(k) && fresh(k));
        const held = new Set((next.muted ?? []).map(keyHexOf));
        const added = [...after].filter((k) => !before.has(k) && !held.has(k) && seatedIn(next, k) && fresh(k)
          && !(next.owner instanceof Uint8Array && keyHexOf(next.owner) === k));
        if (lifted.some((k) => held.has(k)) || added.length > 0) {
          next = { ...next, muted: [...(next.muted ?? []).filter((m) => !lifted.includes(keyHexOf(m))), ...added.map(unhexBytes)] };
        }
      }
      if ('hidden' in revert) {
        const before = new Set(Object.keys(revert.hidden ?? {}));
        const after = new Set(String(entry.applied?.hidden ?? '').split(',').filter(Boolean));
        const fresh = (key) => !outranked(entry, (e) => e.kind === GROUP_KIND.HIDE && e.key === key);
        const hidden = { ...(next.hidden ?? {}) };
        let moved = false;
        for (const key of before) if (!after.has(key) && key in hidden && fresh(key)) { delete hidden[key]; moved = true; }
        for (const key of after) if (!before.has(key) && !(key in hidden) && start.hidden?.[key] && fresh(key)) { hidden[key] = start.hidden[key]; moved = true; }
        if (moved) next = { ...next, hidden };
      }
      if (entry.kind === GROUP_KIND.ADMIT) {
        for (const logged of entry.members ?? []) {
          const keyHex = keyHexOf(logged?.groupKey);
          if (!keyHex || seatedIn(next, keyHex)) continue;
          if (outranked(entry, (e) => (e.kind === GROUP_KIND.REMOVE || e.kind === GROUP_KIND.LEAVE) && names(e, keyHex))) continue;
          const seated = start.members.find((m) => hex(m.groupKey) === keyHex);
          if (!seated) continue;
          next = { ...next, members: [...next.members, seated], candidates: (next.candidates ?? []).filter((c) => hex(c.groupKey) !== keyHex) };
        }
      }
      if (entry.kind === GROUP_KIND.REMOVE) {
        const keyHex = entry.victim?.groupKey ? keyHexOf(entry.victim.groupKey) : (typeof entry.ackOf === 'string' ? entry.ackOf : null);
        const dated = keyHex ? Number(start.removals?.[keyHex] ?? 0) : 0;
        if (dated > Number(next.removals?.[keyHex] ?? 0)) next = { ...next, removals: { ...(next.removals ?? {}), [keyHex]: dated } };
        if (typeof entry.ackOf === 'string' && (next.leavesToAck ?? []).includes(entry.ackOf)) next = { ...next, leavesToAck: next.leavesToAck.filter((k) => k !== entry.ackOf) };
      }
      if (entry.kind === GROUP_KIND.REMOVE && entry.victim?.groupKey) {
        const keyHex = keyHexOf(entry.victim.groupKey);
        if (seatedIn(next, keyHex) && !seatedIn(start, keyHex) && !outranked(entry, (e) => e.kind === GROUP_KIND.ADMIT && names(e, keyHex))) {
          next = {
            ...next,
            members: next.members.filter((m) => hex(m.groupKey) !== keyHex),
            admins: next.admins.filter((a) => keyHexOf(a) !== keyHex),
            muted: (next.muted ?? []).filter((m) => keyHexOf(m) !== keyHex),
          };
        }
      }
    }
    return next;
  };
  const seenMarksOf = (rows, gapped) => {
    const marks = [];
    for (const row of rows ?? []) {
      const top = Number(row.seq) + Math.max(1, Number(row.parts ?? 1)) - 1;
      const key = lower(row.address);
      if (!gapped.has(key)) { marks.push([row.address, top]); continue; }
      const safe = Number(gapped.get(key));
      if (Number.isFinite(safe) && safe >= 0 && top <= safe) marks.push([row.address, top]);
    }
    return marks;
  };
  const questionOf = (kind, args) => {
    if (kind === 'snapshot') {
      const p = args.pointer ?? {};
      return [textOf(args.rosterKey), textOf(args.groupId), p.epoch, p.generation, textOf(p.admin), p.seq, p.parts].join('|');
    }
    if (kind === 'roster') {
      return [textOf(args.rosterKey), textOf(args.groupId), args.generation, (args.epochs ?? []).join(','), (args.adminPublicKeys ?? []).map(textOf).join(',')].join('|');
    }
    return [(args.epochs ?? []).map((e) => `${textOf(e.groupId)}.${e.epoch}.${e.generation}.${textOf(e.key)}`).join(','), (args.memberPublicKeys ?? []).map(textOf).join(',')].join('|');
  };
  const lanesOf = async (kind, args) => {
    const buckets = kind === 'roster'
      ? await lane.rosterBuckets({ rosterKey: args.rosterKey, groupId: args.groupId, generation: args.generation, epochs: args.epochs, adminPublicKeys: args.adminPublicKeys, boundary })
      : await lane.buckets({ epochs: args.epochs, memberPublicKeys: args.memberPublicKeys, boundary });
    return (buckets ?? []).map((b) => lower(b.address));
  };
  const pageMarkOf = (knownSeqOf, address) => {
    const known = Number(typeof knownSeqOf === 'function' ? knownSeqOf(address) : NaN);
    return Number.isFinite(known) ? Math.max(known, 0) : -1;
  };

  const liveReads = () => {
    const asked = [];
    const markedRead = new Set();
    const walkedDeep = new Set();
    const fullWalk = (address) => {
      const key = lower(address);
      const owed = laneDeepWalk.get(key);
      if (!owed || laneClockMs() < owed.notBefore) return false;
      walkedDeep.add(key);
      return true;
    };
    const ask = async (kind, args, read) => {
      const entry = { kind, question: questionOf(kind, args), args, events: [], marks: new Map(), rows: [] };
      asked.push(entry);
      const rows = await read({
        ...args,
        knownSeqOf: (address) => { const known = args.knownSeqOf(address); entry.marks.set(lower(address), pageMarkOf(() => known, address)); return known; },
        onShardFailed: (address, error) => { entry.events.push(['failed', lower(address), error]); note(`shard ${address}`, error); args.onShardFailed?.(address, error); },
        onShardGap: (address, gap) => {
          const key = lower(address);
          entry.events.push(['gap', key, gap]);
          const count = (laneDeepWalk.get(key)?.count ?? 0) + (walkedDeep.has(key) ? 1 : 0);
          const delay = count > 0 ? Math.min(3_600_000, 60_000 * 2 ** Math.min(count - 1, 16)) : 0;
          laneDeepWalk.delete(key);
          laneDeepWalk.set(key, { count, notBefore: laneClockMs() + delay });
          while (laneDeepWalk.size > BOOKKEEPING_MAX) laneDeepWalk.delete(laneDeepWalk.keys().next().value);
          note(`lane gap ${address}`, gap);
          args.onShardGap?.(address, gap);
        },
        onShardRead: (address, info) => {
          if (info?.gap !== false) return;
          markedRead.add(lower(address));
          laneDeepWalk.delete(lower(address));
        },
        fullWalk,
      });
      entry.rows = rows ?? [];
      return entry.rows;
    };
    const io = {
      async readSnapshot(args) {
        let unread = false;
        const row = await lane.readSnapshot({
          ...args, onShardFailed: (address, error) => { unread = true; note(`shard ${address}`, error); }, onShardGap: () => { unread = true; },
        });
        asked.push({ kind: 'snapshot', question: questionOf('snapshot', args), row: row ?? null, unread });
        if (unread) args.onUnread?.();
        return row;
      },
      readStates: typeof readStates === 'function' ? (addresses) => readStates(addresses) : null,
      readRoster: (args) => ask('roster', args, (full) => lane.readRoster(full)),
      read: (args) => ask('daily', args, (full) => lane.read(full)),
    };
    return { io, asked, markedRead };
  };

  const replayedReads = (asked) => {
    const used = new Set();
    const order = new Map();
    for (const entry of asked) for (const row of entry.rows ?? []) order.set(row, order.size);
    let heard = null;
    const lanesHeard = async () => {
      if (heard) return heard;
      heard = { roster: new Map(), daily: new Map() };
      for (const entry of asked) {
        if (entry.kind === 'snapshot' || entry.kind === 'own') continue;
        const byLane = heard[entry.kind];
        const laneAt = (address) => {
          let at = byLane.get(address);
          if (!at) { at = { events: [], rows: [], seqs: new Set(), mark: null }; byLane.set(address, at); }
          return at;
        };
        for (const address of await lanesOf(entry.kind, entry.args)) laneAt(address);
        for (const [type, address, info] of entry.events) laneAt(address).events.push([type, info]);
        for (const [address, mark] of entry.marks) { const at = laneAt(address); at.mark = at.mark === null ? mark : Math.max(at.mark, mark); }
        for (const row of entry.rows) {
          const at = byLane.get(lower(row.address));
          const identity = `${row.seq}|${row.parts ?? 1}|${row.kind}|${row.sentAt ?? ''}|${row.createdAt ?? ''}`;
          if (!at || at.seqs.has(identity)) continue;
          at.seqs.add(identity);
          at.rows.push(row);
        }
      }
      return heard;
    };
    const tell = (args, type, address, info) => {
      if (type === 'failed') args.onShardFailed?.(address, info);
      else if (type === 'gap') args.onShardGap?.(address, info);
    };
    const answer = async (kind, args) => {
      const question = questionOf(kind, args);
      const same = asked.find((entry) => entry.kind === kind && entry.question === question);
      if (same && [...same.marks].every(([address, mark]) => pageMarkOf(args.knownSeqOf, address) >= mark)) {
        for (const [type, address, info] of same.events) { tell(args, type, address, info); used.add(address); }
        for (const address of same.marks.keys()) used.add(address);
        for (const row of same.rows) used.add(lower(row.address));
        return same.rows;
      }
      const byLane = (await lanesHeard())[kind];
      const rows = [];
      for (const address of await lanesOf(kind, args)) {
        const at = byLane.get(address);
        if (!at || (at.mark !== null && pageMarkOf(args.knownSeqOf, address) < at.mark)) {
          args.onShardFailed?.(address, new Error(NOT_READ));
          continue;
        }
        for (const [type, info] of at.events) tell(args, type, address, info);
        used.add(address);
        rows.push(...at.rows);
      }
      return rows.sort((a, b) => order.get(a) - order.get(b));
    };
    const io = {
      async readSnapshot(args) {
        const question = questionOf('snapshot', args);
        const entry = asked.find((held) => held.kind === 'snapshot' && held.question === question);
        if (!entry || entry.unread) args.onUnread?.();
        return entry?.row ?? null;
      },
      readStates: typeof readStates === 'function' ? async () => new Map() : null,
      readRoster: (args) => answer('roster', args),
      read: (args) => answer('daily', args),
    };
    return { io, used };
  };

  const walkRoom = async (record, io, at) => {
    let current = clockTrusted() ? await advanceGroupWindow(record, at) : record;
    const today = currentGroupEpoch(current);
    const rosterKey = groupRosterKeyFor(current, today.generation);
    const rekeys = [];
    const envelopes = new Map();
    const takeRekeys = (folded) => { if (folded.refolded) rekeys.length = 0; rekeys.push(...folded.rekeys); };
    let rosterReadClean = true;
    const forgetReads = (record) => {
      if (Array.isArray(record.baseAt)) return {};
      try { lane.forgetShards?.([...new Set([...(readAddresses.get(hex(record.groupId)) ?? []), ...Object.keys(record.seenSeq ?? {})])]); } catch (error) { note('forget', error); }
      return { seenSeq: {} };
    };
    if (clockTrusted() && rosterKey && current.snapshot && !current.snapshotApplied && !(Number(current.snapshot.epoch) <= groupEpochFromSeconds(at) + 1)) {
      current = { ...current, ...forgetReads(current), snapshot: null, snapshotApplied: true, rosterCursor: Math.min(Number(current.rosterCursor ?? today.epoch), Number(today.epoch) - GROUP_ROSTER_HORIZON_DAYS), ...(Array.isArray(current.baseAt) ? {} : { awaitingBase: true }) };
    }
    if (rosterKey && current.snapshot && !current.snapshotApplied) {
      let unread = false;
      const snap = await io.readSnapshot({ rosterKey, groupId: current.groupId, pointer: current.snapshot, boundary, onUnread: () => { unread = true; } });
      if (snap) {
        const ownReads = current.snapshot?.reads && Number(snap.seq ?? 0) === Number(current.snapshot.seq) && Number(snap.epoch) === Number(current.snapshot.epoch) ? current.snapshot.reads : null;
        current = groupBaseFromSnapshot({ ...foldGroupRows(asGroupBaseRow(current, snap), [snap], { envelopes }).record, snapshotApplied: true }, snap, ownReads);
        if (notLetIn(current) && current.self instanceof Uint8Array && groupMember(current, current.self)) {
          current = { ...current, baseSeated: { generation: Number(snap.generation ?? current.snapshot?.generation ?? 0), stamp: current.baseAt ?? null } };
        }
      }
      else if (!unread && Number(current.snapshot.epoch) < Number(today.epoch)) {
        current = { ...current, ...forgetReads(current), snapshotApplied: true, rosterCursor: Math.min(Number(current.rosterCursor ?? today.epoch), Number(today.epoch) - GROUP_ROSTER_HORIZON_DAYS), ...(Array.isArray(current.baseAt) ? {} : { awaitingBase: true }) };
      }
    }

    const failedShards = new Set();
    const shardFailedHere = (address) => { failedShards.add(lower(address)); };
    const gapped = new Map();
    const shardGapHere = (address, info) => {
      const safe = Number(info?.safeSeq);
      gapped.set(lower(address), Math.min(gapped.has(lower(address)) ? gapped.get(lower(address)) : Infinity, Number.isFinite(safe) && info?.safeSeq !== null ? safe : -1));
    };
    const troubled = (address) => failedShards.has(lower(address)) || gapped.has(lower(address));
    const rosterAddresses = new Set();
    const knownSeqOf = (address) => {
      const key = lower(address);
      const held = current.seenSeq?.[key];
      if (held !== undefined && held !== null) return Number(held);
      return rosterAddresses.has(key) ? 0 : -1;
    };
    const noteSeen = (rows) => { current = noteSeenSeqs(current, seenMarksOf(rows, gapped)); };
    const memberPublicKeys = groupMemberPublicKeys(current);
    const epochs = groupEpochsToRead(current, at, { offset: unreadRotation.get(hex(current.groupId)) ?? 0 }).map((e) => ({ groupId: current.groupId, ...e }));
    const rosterEpochs = [];
    if (rosterKey && current.admins.length > 0) {
      const cursor = Number(current.rosterCursor ?? today.epoch);
      const from = Math.min(cursor - 1, today.epoch - 1);
      for (let e = Math.max(from, today.epoch - GROUP_ROSTER_HORIZON_DAYS); e <= today.epoch; e += 1) rosterEpochs.push(e);
    }
    const rosterReads = [
      ...(rosterEpochs.length > 0 ? [{ rosterKey, generation: today.generation, epochs: rosterEpochs }] : []),
      ...(current.admins.length > 0 ? rosterReadsOfPreviousGeneration(current, today) : []),
      ...(current.admins.length > 0 ? rosterReadsLeftBehind(current) : []),
    ];
    let pendingBeforeSettle = current.pendingControl ?? [];
    let reverted = [];
    const rosterWriters = groupEverAdmins(current);
    const rosterBuckets = [];
    for (const read of rosterReads) {
      rosterBuckets.push(...await lane.rosterBuckets({
        rosterKey: read.rosterKey, groupId: current.groupId, generation: read.generation, epochs: read.epochs, adminPublicKeys: rosterWriters, boundary,
      }));
    }
    const pendingReads = [];
    if (rosterReads.length > 0 && current.self) {
      for (const entry of current.pendingControl ?? []) {
        const generation = Number(entry.generation ?? 0);
        const epoch = Number(entry.epoch);
        if (!Number.isInteger(generation) || !Number.isInteger(epoch)) continue;
        const read = rosterBuckets.some((b) => Number(b.generation) === generation && Number(b.epoch) === epoch && sameKey(b.member, current.self))
          || pendingReads.some((r) => r.generation === generation && r.epochs[0] === epoch);
        if (read) continue;
        const rosterKeyThen = groupRosterKeyFor(current, generation);
        if (rosterKeyThen) pendingReads.push({ rosterKey: rosterKeyThen, generation, epochs: [epoch] });
      }
    }
    const pendingBuckets = [];
    for (const read of pendingReads) {
      pendingBuckets.push(...await lane.rosterBuckets({
        rosterKey: read.rosterKey, groupId: current.groupId, generation: read.generation, epochs: read.epochs, adminPublicKeys: [current.self], boundary,
      }));
    }
    for (const bucket of [...rosterBuckets, ...pendingBuckets]) rosterAddresses.add(lower(bucket.address));
    const buckets = await lane.buckets({ epochs, memberPublicKeys, boundary });
    {
      const read = readAddresses.get(hex(current.groupId)) ?? new Set();
      for (const b of [...rosterBuckets, ...pendingBuckets, ...buckets]) if (read.size < 50_000) read.add(lower(b.address));
      readAddresses.set(hex(current.groupId), read);
    }
    const states = typeof io.readStates === 'function'
      ? await io.readStates([...rosterBuckets, ...pendingBuckets, ...buckets].map((b) => b.address))
      : null;
    if (rosterReads.length > 0) {
      const rosterRows = [];
      for (const read of rosterReads) {
        rosterRows.push(...await io.readRoster({
          rosterKey: read.rosterKey, groupId: current.groupId, generation: read.generation, epochs: read.epochs,
          adminPublicKeys: rosterWriters, states, knownSeqOf, boundary, onShardFailed: shardFailedHere, onShardGap: shardGapHere,
        }));
      }
      for (const read of pendingReads) {
        rosterRows.push(...await io.readRoster({
          rosterKey: read.rosterKey, groupId: current.groupId, generation: read.generation, epochs: read.epochs,
          adminPublicKeys: [current.self], states, knownSeqOf, boundary, onShardFailed: shardFailedHere, onShardGap: shardGapHere,
        }));
      }
      noteSeen(rosterRows);
      current = noteRosterSeen(current, rosterRows);
      current = noteGroupSeqFromRows(current, rosterRows);
      const adminsBefore = new Set(groupEverAdmins(current).map(hex));
      const folded = foldGroupRows(current, rosterRows, { envelopes });
      current = folded.record;
      takeRekeys(folded);
      const newAdmins = groupEverAdmins(current).filter((a) => !adminsBefore.has(hex(a)));
      let adminsSettled = true;
      if (newAdmins.length > 0) {
        const extraBuckets = [];
        for (const read of rosterReads) {
          extraBuckets.push(...await lane.rosterBuckets({
            rosterKey: read.rosterKey, groupId: current.groupId, generation: read.generation, epochs: read.epochs, adminPublicKeys: newAdmins, boundary,
          }));
        }
        for (const bucket of extraBuckets) rosterAddresses.add(lower(bucket.address));
        let extraStates = states;
        if (typeof io.readStates === 'function' && extraBuckets.length > 0) {
          const more = await io.readStates(extraBuckets.map((b) => b.address));
          extraStates = new Map([...asStatesMap(states), ...asStatesMap(more)]);
        }
        const extraRows = [];
        for (const read of rosterReads) {
          extraRows.push(...await io.readRoster({
            rosterKey: read.rosterKey, groupId: current.groupId, generation: read.generation, epochs: read.epochs,
            adminPublicKeys: newAdmins, states: extraStates, knownSeqOf, boundary, onShardFailed: shardFailedHere, onShardGap: shardGapHere,
          }));
        }
        noteSeen(extraRows);
        current = noteRosterSeen(current, extraRows);
        current = noteGroupSeqFromRows(current, extraRows);
        const adminsThen = new Set(groupEverAdmins(current).map(hex));
        const foldedMore = foldGroupRows(current, extraRows, { envelopes });
        current = foldedMore.record;
        takeRekeys(foldedMore);
        rosterBuckets.push(...extraBuckets);
        adminsSettled = groupEverAdmins(current).every((a) => adminsThen.has(hex(a)));
      }
      const rosterClean = rosterBuckets.every((b) => !troubled(b.address)) && (current.snapshotApplied !== false) && adminsSettled;
      rosterReadClean = rosterClean;
      if (rosterClean && (Number(current.rosterCursor) !== Number(today.epoch) || current.previousRoster)) current = { ...current, rosterCursor: today.epoch, previousRoster: null };
      const ownBuckets = [...rosterBuckets, ...pendingBuckets].filter((b) => sameKey(b.member, current.self));
      const cleanLanes = new Set(ownBuckets.map((b) => `${Number(b.generation)}.${Number(b.epoch)}`));
      for (const b of ownBuckets) if (troubled(b.address)) cleanLanes.delete(`${Number(b.generation)}.${Number(b.epoch)}`);
      pendingBeforeSettle = current.pendingControl ?? [];
      const settled = settlePendingControl(current, { rosterRows, cleanLanes, nowSec: at });
      reverted = settled.reverted;
      current = settled.record;
    }

    if (rosterReads.length === 0 && (Number(current.rosterCursor) !== Number(today.epoch) || current.previousRoster)) current = { ...current, rosterCursor: today.epoch, previousRoster: null };
    let laneBuckets = buckets;
    let laneStates = states;
    const membersNow = groupMemberPublicKeys(current);
    const membersChanged = membersNow.length !== memberPublicKeys.length || membersNow.some((k, i) => !sameKey(k, memberPublicKeys[i]));
    if (membersChanged) {
      laneBuckets = await lane.buckets({ epochs, memberPublicKeys: membersNow, boundary });
      const fetched = new Set([...rosterBuckets, ...buckets].map((b) => lower(b.address)));
      const missing = laneBuckets.map((b) => b.address).filter((a) => !fetched.has(lower(a)));
      if (missing.length > 0 && typeof io.readStates === 'function') {
        const more = await io.readStates(missing);
        laneStates = new Map([...asStatesMap(states), ...asStatesMap(more)]);
      }
    }
    const rows = await io.read({
      epochs, memberPublicKeys: groupMemberPublicKeys(current), states: laneStates, knownSeqOf, boundary, onShardFailed: shardFailedHere, onShardGap: shardGapHere,
    });
    return { current, rows, rekeys, envelopes, epochs, laneBuckets, rosterBuckets, pendingBuckets, gapped, troubled, pendingBeforeSettle, reverted, rosterReadClean };
  };

  const finishRoom = async (start, walked, { deliver, verdicts, readFromMs }) => {
    let { current } = walked;
    const { rows, epochs, laneBuckets, rosterBuckets, pendingBuckets, gapped, troubled, pendingBeforeSettle } = walked;
    for (const entry of walked.reverted) note('control write taken back', new Error(`kind ${entry.kind}, seq ${entry.seq}`));
    for (const entry of walked.reverted) {
      if (entry.kind !== GROUP_KIND.ADMIT) continue;
      for (const member of entry.members ?? []) {
        const owedStill = (start.accessOwed ?? []).some((o) => String(o.groupKey ?? '').toLowerCase() === String(member?.groupKey ?? '').toLowerCase() && o.reinvite !== true);
        if (HEX_KEY.test(String(member?.groupKey ?? ''))) {
          current = noteGroupCandidateHeld(current, unhexBytes(String(member.groupKey)), { heldGeneration: owedStill ? null : Number(entry.generation ?? 0) });
        }
      }
    }
    if (requests) {
      for (const entry of walked.reverted) {
        if (entry.kind !== GROUP_KIND.ADMIT) continue;
        for (const member of entry.members ?? []) {
          const owedStill = (start.accessOwed ?? []).some((o) => String(o.groupKey ?? '').toLowerCase() === String(member?.groupKey ?? '').toLowerCase() && o.reinvite !== true);
          const held = owedStill ? {} : { hg: Number(entry.generation ?? 0) };
          try { await requests.add(hex(current.groupId), { ...member, at: Number(entry.at ?? 0), sg: 1, ...held }); } catch (error) { note('requests', error); }
        }
      }
    }
    const seenBeforeDaily = current.seenSeq ?? {};
    current = noteSeenSeqs(current, seenMarksOf(rows, gapped));
    current = noteGroupSeqFromRows(current, rows);
    const beforeDaily = current;
    const folded = foldGroupRows(current, rows, { envelopes: walked.envelopes });
    current = folded.refolded ? keepPendingOwnWrites(beforeDaily, folded.record) : folded.record;
    const rekeys = folded.refolded ? folded.rekeys : [...walked.rekeys, ...folded.rekeys];
    const rosterRead = walked.rosterReadClean === true;
    if (rosterRead) cleanReads.set(hex(current.groupId), (cleanReads.get(hex(current.groupId)) ?? 0) + 1);
    lastReadClean.set(hex(current.groupId), rosterRead);
    unreadRotation.set(hex(current.groupId), rosterRead ? 0 : (unreadRotation.get(hex(current.groupId)) ?? 0) + GROUP_UNREAD_DAYS_PER_PASS);
    if (rosterRead && current.leftUnsettled) current = { ...current, leftUnsettled: false };
    const readWhole = rosterRead ? epochs.filter((e) => !laneBuckets.some((b) => Number(b.epoch) === Number(e.epoch) && troubled(b.address))) : [];
    const readBefore = new Set(current.epochs.filter((e) => e.read === true).map((e) => `${e.epoch}.${e.generation}`));
    current = markGroupEpochsRead(current, readWhole, now());
    const ownLaneRead = !laneBuckets.some((b) => sameKey(b.member, current.self) && troubled(b.address));
    const heldKey = heldKeyOf(current);
    let heldLanes = null;
    const deriveHeldLanes = async () => { if (!heldLanes) heldLanes = await lane.buckets({ epochs: current.epochs.map((e) => ({ groupId: current.groupId, ...e })), memberPublicKeys: groupMemberPublicKeys(current), boundary }); return heldLanes; };
    if (pruneKeys.get(hex(current.groupId)) !== heldKey) {
      current = pruneSeenSeq(current, [...rosterBuckets, ...pendingBuckets, ...(await deriveHeldLanes())].map((b) => b.address));
      pruneKeys.set(hex(current.groupId), heldKey);
    }

    current = noteLetIn(current, { clean: walked.rosterReadClean === true });

    const ready = walked.rosterReadClean === true;
    const claimedAt = Math.max(-1, ...(current.epochs ?? []).filter((e) => e.speculative === true).map((e) => Number(e.generation)));
    const refusedRows = new Set((Array.isArray(current.controlRows) ? current.controlRows : []).filter((s) => s.bad === true).map((s) => s.k));
    const judging = new Map();
    for (const r of [...pendingGroupRekeys(current), ...rekeys]) if (r?.envelope instanceof Uint8Array) judging.set(r.k ?? `${r.generation}.${r.epoch}.${hex(r.sender ?? new Uint8Array())}`, r);
    const inChainOrder = [...judging.values()].sort((x, y) => (Number(x.generation) - Number(y.generation)) || (stampBefore(x.stamp, y.stamp) ? -1 : 1));
    const waitingGenerations = new Set();
    let tookKeyChange = false;
    const earliestOnly = notLetIn(current);
    let heldFrom = Number.POSITIVE_INFINITY;
    for (const rekey of inChainOrder) {
      if (rekey.k && refusedRows.has(rekey.k)) continue;
      if ([...waitingGenerations].some((g) => Number(rekey.generation) >= g)) continue;
      if (earliestOnly && Number(rekey.generation) >= heldFrom) {
        if (ready && Number(rekey.generation) === heldFrom && rekey.sender instanceof Uint8Array && !sameKey(rekey.sender, current.self) && !current.leftAt
          && groupMember(current, current.self) && !(rekey.victim instanceof Uint8Array && sameKey(rekey.victim, current.self))
          && !(current.keyLeftOut && current.keyLeftOut.by === hex(rekey.sender) && Number(current.keyLeftOut.generation) === Number(rekey.generation))) {
          current = { ...current, keyLeftOut: { by: hex(rekey.sender), generation: Number(rekey.generation), at: now() } };
        }
        continue;
      }
      let opened = null;
      let openFailed = false;
      try {
        opened = await openGroupRekeyEnvelope({
          groupId: current.groupId,
          envelope: rekey.envelope,
          memberGroupKey: current.self,
          x25519SecretKey: identity.x25519SecretKey,
          mlKem768SecretKey: identity.mlKem768SecretKey,
        });
      } catch (error) {
        note('rekey', error);
        if (/^(rekey envelope is truncated|not a rekey envelope|rekey envelope length does not match its count)$/.test(String(error?.message))) {
          current = refuseRekey(current, rekey, null);
          continue;
        }
        openFailed = true;
      }
      if (opened && Number(opened.generation) !== Number(rekey.generation)) { opened = null; openFailed = true; }
      if (opened && groupGenerationClaim(current, opened.generation, opened.key) === 'held') continue;
      {
        const shown = (current.epochs ?? []).find((e) => Number(e.generation) === Number(rekey.generation) && e.speculative !== true && Array.isArray(e.stamp));
        if (shown && Array.isArray(rekey.stamp) && stampBefore(shown.stamp, rekey.stamp)) continue;
      }
      const verdict = await judgeRekey(current, rekey, opened?.key ?? null, { ready, openFailed });
      if (ready && verdict.state === 'wait' && verdict.leftOut === true && verdict.midnight !== true && settledByTrusted(current, rekey)) {
        current = markGroupRekeyBad(current, rekey.k);
        if (current.keyLeftOut && Number(current.keyLeftOut.generation) === Number(rekey.generation)
          && current.keyLeftOut.by === hex(rekey.sender ?? new Uint8Array())) current = { ...current, keyLeftOut: null };
        continue;
      }
      if (verdict.state === 'bad' && verdict.rule && (verdict.missing ?? []).length > 0 && claimedAt >= 0 && Number(rekey.generation) > claimedAt) continue;
      if (verdict.state === 'bad' && verdict.rule) current = refuseRekey(current, rekey, opened);
      if (verdict.leftOut && ready && rekey.sender instanceof Uint8Array && !sameKey(rekey.sender, current.self)
        && (earliestOnly || !(Number(rekey.stamp?.[0] ?? Number.POSITIVE_INFINITY) < Number(groupAdmittedAt(current, current.self) ?? 0)))
        && !current.leftAt && groupMember(current, current.self) && !(rekey.victim instanceof Uint8Array && sameKey(rekey.victim, current.self))
        && Number(currentGroupEpoch(current)?.generation ?? 0) < Number(rekey.generation)
        && !(current.keyLeftOut && Number(current.keyLeftOut.generation) >= Number(rekey.generation))) {
        current = { ...current, keyLeftOut: { by: hex(rekey.sender), generation: Number(rekey.generation), at: now() } };
      }
      if (verdict.state === 'wait' && verdict.midnight === true) waitingGenerations.add(Number(rekey.generation));
      if (earliestOnly && verdict.state !== 'ok' && !(verdict.state === 'bad' && verdict.rule)) heldFrom = Math.min(heldFrom, Number(rekey.generation));
      if (verdict.state !== 'ok' || !opened) continue;
      const heldBefore = holdsGroupGeneration(current, opened.generation, opened.key);
      current = adoptGroupGeneration(current, { epoch: rekey.epoch, generation: opened.generation, key: opened.key, stamp: rekey.stamp ?? null });
      if (!holdsGroupGeneration(current, opened.generation, opened.key)) continue;
      current = noteGroupRekeyKey(current, opened.generation, opened.key, rekey.epoch);
      if (heldBefore) continue;
      tookKeyChange = true;
      current = noteGroupRosterKey(current, opened.generation,
        await groupRosterKey({ key: opened.key, groupId: current.groupId, generation: opened.generation }));
      const leftBehind = walked.rosterReadClean === true ? null
        : { generation: Number(currentGroupEpoch(start)?.generation ?? 0), from: Math.min(Number(start.rosterCursor ?? rekey.epoch), Number(rekey.epoch)), to: Number(rekey.epoch) };
      current = { ...current, snapshot: null, snapshotApplied: true, admitsSinceSnapshot: 0, rosterCursor: rekey.epoch, ...(leftBehind && leftBehind.generation < opened.generation ? { previousRoster: leftBehind } : {}) };
      current = await oweLeftOut(current, rekey, opened.key);
    }
    current = settleGroupRekeyEnvelopes(current);
    current = foldGroupRowsAgainIfLate(current);
    {
      const seat = current.self instanceof Uint8Array ? groupMember(current, current.self) : null;
      const sameBytes = (x, y) => x instanceof Uint8Array && y instanceof Uint8Array && x.length === y.length && x.every((b, i) => b === y[i]);
      const foreign = Boolean(seat) && seat.x25519PublicKey instanceof Uint8Array && seat.mlKem768PublicKey instanceof Uint8Array
        && identity.x25519PublicKey instanceof Uint8Array && identity.mlKem768PublicKey instanceof Uint8Array
        && !(sameBytes(seat.x25519PublicKey, identity.x25519PublicKey) && sameBytes(seat.mlKem768PublicKey, identity.mlKem768PublicKey));
      if (foreign && !current.seatNotMine) current = { ...current, seatNotMine: { by: hex(current.self), generation: Number(currentGroupEpoch(current)?.generation ?? 0), at: now() } };
      else if (!foreign && current.seatNotMine) current = { ...current, seatNotMine: null };
    }
    if (current.keyLeftOut && Number(currentGroupEpoch(current)?.generation ?? 0) >= Number(current.keyLeftOut.generation)) current = { ...current, keyLeftOut: null };
    current = noteLetIn(current, { clean: walked.rosterReadClean === true });
    current = await sealOwnSeat(current);
    const silencedBefore = new Set((start.muted ?? []).map(hex));
    const silencedAfter = new Set((current.muted ?? []).map(hex));
    const hiddenBefore = new Set(Object.keys(start.hidden ?? {}));
    const hiddenAfter = new Set(Object.keys(current.hidden ?? {}));
    const liftedNow = [...silencedBefore].filter((k) => !silencedAfter.has(k));
    const unhiddenNow = [...hiddenBefore].filter((k) => !hiddenAfter.has(k));
    const handedBefore = (m) => Number(m.seq) + Math.max(1, Number(m.parts ?? 1)) - 1 <= Number(seenBeforeDaily[String(m.address ?? '').toLowerCase()] ?? -1);
    const leftBefore = current.leftAt ? Number(start.leftAt ?? 0) : 0;
    const messages = folded.messages
      .filter((m) => m.hidden || !handedBefore(m))
      .filter((m) => !(leftBefore > 0) || sameKey(m.senderGroupKey, current.self) || Number(m.payload?.sentAt ?? 0) <= leftBefore);
    const entry = {
      groupId: hex(current.groupId), record: current, messages, ownLaneRead,
      readFromMs,
      silencedNow: [...silencedAfter].filter((k) => !silencedBefore.has(k)),
      liftedNow,
      hiddenNow: [...hiddenAfter].filter((k) => !hiddenBefore.has(k)),
      unhiddenNow,
    };
    let stored = true;
    if (typeof deliver === 'function') {
      try { stored = (await deliver(entry)) !== false; } catch (error) { note('deliver', error); stored = false; }
    }
    if (!stored) {
      const seenSeq = { ...(current.seenSeq ?? {}) };
      for (const row of rows) {
        const key = String(row.address ?? '').toLowerCase();
        if (key in seenBeforeDaily) seenSeq[key] = seenBeforeDaily[key]; else delete seenSeq[key];
      }
      current = { ...current, seenSeq, epochs: current.epochs.map((e) => (e.read === true && !readBefore.has(`${e.epoch}.${e.generation}`) ? { ...e, read: false } : e)) };
      try { lane.forgetShards?.([...new Set(rows.map((row) => lower(row.address ?? '')))]); } catch (error) { note('forget', error); }
    }
    const reborn = [];
    {
      const held = current.candidates ?? [];
      const settled = held.map((c) => settleRequest(current, c));
      if (settled.some((s, i) => s !== held[i])) {
        settled.forEach((s, i) => { if (s && s !== held[i]) reborn.push(s); });
        current = { ...current, candidates: settled.filter(Boolean) };
      }
    }
    await persist(current);
    if (requests) {
      const listed = new Set((current.candidates ?? []).map((c) => hex(c.groupKey)));
      for (const c of start.candidates ?? []) {
        if (listed.has(hex(c.groupKey))) continue;
        try { await requests.remove(hex(current.groupId), hex(c.groupKey)); } catch (error) { note('requests', error); }
      }
      for (const c of reborn) {
        try { await requests.add(hex(current.groupId), serializeGroupCandidate(c)); } catch (error) { note('requests', error); }
      }
    }
    const leaveDay = Math.floor(Number(current.leftAt ?? 0) / GROUP_EPOCH_SECONDS);
    const leaveLaneHidden = !(Number(current.leaveSent?.chainAt ?? 0) > 0) && current.self instanceof Uint8Array
      && laneBuckets.some((b) => sameKey(b.member, current.self) && Math.abs(Number(b.epoch) - leaveDay) <= 1 && troubled(b.address));
    if (current.leftAt && current.leftHere === true && walked.rosterReadClean === true && !tookKeyChange && !ownLeaveLanded(current) && !leaveLaneHidden
      && (Number(currentGroupEpoch(current)?.generation ?? 0) > Number(current.leaveSent?.generation ?? -1) || current.leaveSent?.waiting === true)) {
      try { current = await writeOwnLeave(current); } catch (error) { note('leave again', error); }
    }
    if (!current.leftAt) {
      current = await republishLostRekeys(current, pendingBeforeSettle, { defer: tookKeyChange, hold: walked.rosterReadClean !== true });
      current = await writeConfirmedRoster(current, start);
      if (!tookKeyChange) current = await writeOwedRoster(current);
      current = await recutRefused(current);
      current = await applyEntryVerdicts(current, verdicts);
    }
    if (liftedNow.length > 0 || unhiddenNow.length > 0) {
      current = await persist(await forgetLiftedLanes(current, { members: liftedNow.map(unhexBytes), rows: unhiddenNow }));
    }
    return { ...entry, record: current };
  };

  const passRoom = (id, deliver) => passLocked(id, async () => {
    const found = records.get(id);
    if (!found) return [];
    if (found.leftAt && found.leftUnsettled !== true && now() - Number(found.leftAt) > GROUP_LEFT_READ_S && !ownLeaveUnlanded(found)) return [];
    const at = now();
    const readFromMs = Date.now();
    const reads = liveReads();
    const adminsBefore = adminsWritten.get(id) ?? 0;
    const forget = (addresses) => {
      if (addresses.length === 0) return;
      try { lane.forgetShards?.(addresses); } catch (error) { note('forget', error); }
    };
    let verdicts = [];
    try {
      const walked = await walkRoom(found, reads.io, at);
      verdicts = await readEntryVerdicts(walked.current);
      if (pruneKeys.get(id) !== heldKeyOf(walked.current)) {
        await lane.buckets({ epochs: walked.current.epochs.map((e) => ({ groupId: walked.current.groupId, ...e })), memberPublicKeys: groupMemberPublicKeys(walked.current), boundary });
      }
    } catch (error) {
      forget([...reads.markedRead]);
      note(`group ${id}`, error);
      lastReadClean.set(id, false);
      return [];
    }
    return locked(id, async () => {
      const start = records.get(id);
      const replay = replayedReads(reads.asked);
      let walked = null;
      try {
        if (start) walked = await walkRoom(start, replay.io, at);
        if (walked) walked = { ...walked, current: keepPendingOwnWrites(start, walked.current) };
      } catch (error) { note(`group ${id}`, error); }
      forget([...reads.markedRead].filter((address) => !(walked && replay.used.has(address))));
      if (!walked) { lastReadClean.set(id, false); return []; }
      try {
        const finished = await finishRoom(start, walked, { deliver, verdicts, readFromMs });
        if ((adminsWritten.get(id) ?? 0) !== adminsBefore) lastReadClean.set(id, false);
        return [finished];
      } catch (error) {
        forget([...reads.markedRead]);
        note(`group ${id}`, error);
        lastReadClean.set(id, false);
        return [];
      }
    });
  });

  const leaveRowsOf = (record, due) => {
    const rows = [];
    for (let i = 0; i < due.length; i += GROUP_REMOVE_ALSO_MAX + 1) {
      const batch = due.slice(i, i + GROUP_REMOVE_ALSO_MAX + 1);
      const [first, ...rest] = batch;
      rows.push([batch, encodeGroupRemove({
        groupKey: unhexBytes(first[0]), generation: Number(currentGroupEpoch(record)?.generation ?? 0), envelope: null, sentAt: now(),
        also: rest.map(([id, at]) => [unhexBytes(id), at]),
        leave: true,
      })]);
    }
    return rows;
  };
  const writeLeavesDown = async (start, due) => {
    let record = start;
    const groupId = hex(record.groupId);
    for (const [batch, payload] of leaveRowsOf(start, due)) {
      const { messages, firstSeq, lastSeq: seq, state, record: floored, route } = await publishRoster(record, GROUP_KIND.REMOVE, payload);
      await sendOrLanded(messages, route);
      for (const [id] of batch) ackInFlight.set(`${groupId}.${id}`, now());
      record = await persist(notePendingControl(noteGroupSeq(floored, { ...state, seq }), {
        kind: GROUP_KIND.REMOVE, epoch: state.epoch, generation: state.generation, seq: firstSeq, at: now(),
        victim: null, victimWasAdmin: false, rekey: null, ackOf: batch[0][0], revert: {},
      }));
    }
    return record;
  };

  const ownLeaveWaits = (record) => !isGroupAdmin(record, record.self) && !groupMember(record, record.self);
  const writeOwnLeave = async (record) => {
    const sentAt = now();
    const payload = encodeGroupLeave({ groupKey: record.self, sentAt });
    const waiting = ownLeaveWaits(record);
    const viaRoster = isGroupAdmin(record, record.self) || waiting;
    const doors = new Map();
    const doorFor = async (at) => {
      const generation = generationForEpochAt(Number(at), boundary);
      if (!doors.has(generation)) doors.set(generation, await doorArgs(at, record.groupId));
      return doors.get(generation);
    };
    let first;
    let daily = null;
    try {
      first = await (viaRoster ? publishRoster : publish)(record, GROUP_KIND.LEAVE,
        waiting ? encodeGroupLeave({ groupKey: record.self, sentAt, waiting: true }) : payload, waiting ? { ownLeave: true, doorFor } : { doorFor });
      if (waiting) daily = await publish(noteGroupSeq(first.record, { ...first.state, seq: first.lastSeq }), GROUP_KIND.LEAVE, payload, { doorFor });
    } catch (error) {
      for (const args of doors.values()) unroute(args);
      throw error;
    }
    await sendOrLanded([...first.messages, ...(daily?.messages ?? [])], { ...(daily ?? first).route, whole: true });
    const { state } = first;
    const after = daily ? noteGroupSeq(daily.record, { ...daily.state, seq: daily.lastSeq }) : noteGroupSeq(first.record, { ...state, seq: first.lastSeq });
    const leftAt = Number(record.leftAt ?? 0) || sentAt;
    const chainAt = Number(record.leftAt ?? 0) > 0 ? Number(record.leaveSent?.chainAt ?? 0) : 0;
    return persist({ ...after, leftAt, leftHere: true,
      leaveSent: { generation: Number(state.generation ?? 0), at: now(), ...(waiting ? { waiting: true } : {}), ...(chainAt > 0 ? { chainAt } : {}) } });
  };
  const ownLeaveLanded = (record) => !(record.self instanceof Uint8Array) || !groupMember(record, record.self) || Number(record.leaving?.[hex(record.self)] ?? 0) > 0
    || (Number(record.leftAt ?? 0) > 0 && Number(record.goneAt?.[hex(record.self)] ?? 0) >= Number(record.leftAt))
    || (Number(record.leftAt ?? 0) > 0 && Number(record.admittedAsk ?? 0) > (Number(record.leaveSent?.chainAt ?? 0) > 0 ? Number(record.leaveSent.chainAt) : Number(record.leftAt)));
  const ownLeaveWaitsOnAChange = (record) => record.self instanceof Uint8Array && Boolean(groupMember(record, record.self))
    && Number(record.leaving?.[hex(record.self)] ?? 0) > 0 && pendingGroupRekeys(record).length > 0;
  const ownLeaveUnlanded = (record) => record.leftHere === true && (!ownLeaveLanded(record) || ownLeaveWaitsOnAChange(record) || record.leaveSent?.waiting === true)
    && now() - Math.max(Number(record.leaveSent?.at ?? 0), Number(record.leftAt ?? 0)) <= GROUP_CONTROL_ABANDON_S;

  const api = {
    list() { return [...records.values()]; },
    get(groupId) { return records.get(String(groupId)) ?? null; },
    readsClean(groupId) { return cleanReads.get(String(groupId).toLowerCase()) ?? 0; },

    laneProvenLive(groupId, lane = 'daily') {
      const record = records.get(String(groupId));
      if (!record) return false;
      const state = currentGroupEpoch(record);
      return provenLiveKeys.has(laneKeyOf({ groupId: record.groupId, lane, epoch: state.epoch, generation: state.generation }));
    },

    async load() {
      records.clear();
      let stored = [];
      try { stored = await store.list(); } catch (error) { note('load', error); }
      for (const row of stored) {
        try {
          const record = parseGroupRecord(row);
          records.set(hex(record.groupId), record);
        } catch (error) { note('parse', error); }
      }
      for (const record of records.values()) {
        try { await seedOf(record.groupId); } catch (error) { note('seed', error); }
      }
      for (const record of [...records.values()]) {
        if (record.leftAt || !record.self || !record.admins.some((a) => sameKey(a, record.self))) continue;
        if (record.members.some((m) => sameKey(m.groupKey, record.self))) continue;
        await persist({ ...record, members: [...record.members, selfMember(record.self)] });
      }
      if (requests) {
        for (const record of [...records.values()]) {
          const id = hex(record.groupId);
          const carried = record.candidates ?? [];
          try {
            for (const candidate of carried) await requests.add(id, serializeGroupCandidate(candidate));
          } catch (error) { note('requests', error); }
          const waiting = (await queueList(id)) ?? carried;
          const seated = waiting.filter((c) => c.signed !== true || requestSpent(record, c.groupKey, groupCandidateAskedAt(c), matchPendingGroupInvite(record, c)));
          for (const gone of seated) {
            try { await requests.remove(id, hex(gone.groupKey)); } catch (error) { note('requests', error); }
          }
          const open = [];
          for (const c of waiting.filter((row) => !seated.includes(row))) {
            const now = settleRequest(record, c) ?? c;
            if (now !== c) { try { await requests.add(id, serializeGroupCandidate(now)); } catch (error) { note('requests', error); } }
            open.push(now);
          }
          records.set(id, { ...record, candidates: open });
          if (carried.length > 0) await persist({ ...record, candidates: open });
        }
      }
      return this.list();
    },

    async create({ name = null } = {}) {
      const { foundingSeed, ...founding } = await createGroupFounding({ entropy: randomEntropy(random), createdAtSec: now() });
      const memberSeed = await seedOf(founding.groupId);
      const self = groupMemberPublicKey(memberSeed);
      const me = selfMember(self);
      const root = groupRootOfFounding(signGroupFounding({ foundingSeed, groupId: founding.groupId, founderKey: self }));
      return persist(await sealOwnSeat({ ...createGroupRecord({ founding, name, self, members: [me], admins: [self], owner: self, openedAt: now() }), root }));
    },

    secretFor(groupId, { admitted = false, since = null, for: forKey = null, chainAfter = null } = {}) {
      const record = this.get(groupId);
      if (!record) throw new Error('no such group');
      const state = currentGroupEpoch(record);
      const rosterKey = groupRosterKeyFor(record, state.generation);
      const snapshot = record.snapshot && Number(record.snapshot.generation) === Number(state.generation)
        && Number(record.snapshot.epoch) <= groupEpochFromSeconds(now()) + 1 ? record.snapshot : null;
      const first = admitted ? record.rekeyKeys?.[String(state.generation)] : null;
      const firstKey = first && /^[0-9a-f]{64}$/.test(String(first.key)) ? unhexBytes(first.key) : null;
      const day = firstKey && Number.isSafeInteger(since) && since <= Number(first.epoch) && holdsGroupGeneration(record, state.generation, firstKey)
        ? { key: firstKey, epoch: Number(first.epoch) }
        : admitted && Number.isSafeInteger(since)
        ? record.epochs
          .filter((e) => Number(e.generation) === Number(state.generation) && Number(e.epoch) >= since && Number(e.epoch) <= Number(state.epoch))
          .reduce((first, e) => (!first || Number(e.epoch) < Number(first.epoch) ? e : first), null) ?? state
        : state;
      return {
        groupId: hex(record.groupId),
        key: hex(day.key),
        epoch: day.epoch,
        generation: state.generation,
        name: record.name,
        inviter: record.self ? hex(record.self) : null,
        rosterKey: rosterKey ? hex(rosterKey) : null,
        admins: (record.admins ?? []).map(hex).sort().slice(0, 32),
        snapshot: snapshot
          ? { epoch: snapshot.epoch, generation: snapshot.generation, admin: hex(snapshot.admin), seq: snapshot.seq, parts: snapshot.parts }
          : null,
        at: now(),
        ...(typeof forKey === 'string' && HEX_KEY.test(forKey) ? { for: forKey.toLowerCase() } : {}),
        ...(isGroupOwner(record, record.self) && sealOf(record) ? { ownerSeal: sealOf(record) } : {}),
        ...(groupRootIn(record.root) ? { root: groupRootIn(record.root) } : {}),
        ...(admitted ? { admitted: true } : {}),
        ...(admitted && Number.isSafeInteger(since) ? { chain: Object.entries(record.rekeyKeys ?? {}).map(([g, v]) => ({ generation: Number(g), key: String(v.key), epoch: Number(v.epoch) }))
          .filter((link) => link.epoch >= since).sort((x, y) => x.generation - y.generation) } : {}),
        refused: refusedDigests(record),
        ...(!admitted && Number.isSafeInteger(chainAfter) ? { chain: Object.entries(record.rekeyKeys ?? {}).map(([g, v]) => ({ generation: Number(g), key: String(v.key), epoch: Number(v.epoch) }))
          .filter((link) => link.generation > chainAfter && link.generation <= Number(state.generation)).sort((x, y) => x.generation - y.generation) } : {}),
      };
    },

    accessOwed() {
      const out = [];
      for (const record of records.values()) {
        if (record.leftAt) continue;
        for (const owed of record.accessOwed ?? []) {
          const groupKey = unhexBytes(owed.groupKey);
          out.push({
            groupId: hex(record.groupId), groupKey, groupKeyHex: owed.groupKey, wallet: owed.wallet ?? null, keyId: owed.keyId ?? null,
            name: owed.name ?? null, at: Number(owed.at ?? 0), since: owed.since ?? null, member: Boolean(groupMember(record, groupKey)),
            ...(owed.reinvite === true ? { reinvite: true, ...(Number.isSafeInteger(owed.chainAfter) ? { chainAfter: owed.chainAfter } : {}) } : {}),
          });
        }
      }
      return out;
    },

    async noteAccessSent(groupId, groupKey) {
      const record = this.get(groupId);
      if (!record) return null;
      const next = clearGroupAccessOwed(record, groupKey);
      return next === record ? record : persist(next);
    },

    controlPlan(groupId, kind, { admins = null, owner = null, members = null, name = null, groupKey = null, key = null, excerpt = '', entryFee = undefined, leave = false } = {}) {
      const record = this.get(groupId);
      if (!record) throw new Error('no such group');
      if (kind === GROUP_KIND.REMOVE && leave) {
        return groupCapsulePlan(encodeGroupRemove({ groupKey: groupKey ?? record.self, generation: Number(currentGroupEpoch(record)?.generation ?? 0), envelope: null, sentAt: now(), also: [], leave: true }).length);
      }
      if (kind === GROUP_KIND.MUTE) return groupCapsulePlan(encodeGroupMute({ groupKey: groupKey ?? record.self, sentAt: now() }).length);
      if (kind === GROUP_KIND.HIDE) return groupCapsulePlan(encodeGroupHide({ key: key ?? `0.0.${hex(record.self)}.0`, excerpt, sentAt: now() }).length);
      if (kind === GROUP_KIND.LEAVE) return groupCapsulePlan(encodeGroupLeave({ groupKey: record.self, sentAt: now() }).length);
      const payload = kind === GROUP_KIND.ADMIT
        ? encodeGroupAdmit({ members: members ?? [], sentAt: now(), asOf: record.rosterSeen ?? {}, asked: (members ?? []).map((m) => groupCandidateAskedAt(m)) })
        : kind === GROUP_KIND.PROFILE
          ? encodeGroupProfile(entryFee === undefined ? { name: String(name ?? record.name ?? ''), sentAt: now() } : { entryFee, sentAt: now() })
          : encodeGroupAdmins({ admins: admins ?? record.admins, owner, sentAt: now(), ...(!owner || sameKey(owner, groupOwnerKey(record)) ? { ownerSeal: sealOf(record) } : {}),
            ...(owner && !sameKey(owner, groupOwnerKey(record)) && groupRootKeys(record) ? { link: '0'.repeat(128) } : {}) });
      return groupCapsulePlan(payload.length);
    },

    leavePlans(groupId) {
      const record = this.get(groupId);
      if (!record) throw new Error('no such group');
      const plan = (waiting) => groupCapsulePlan(encodeGroupLeave({ groupKey: record.self, sentAt: now(), waiting }).length);
      if (ownLeaveWaits(record)) return [{ lane: 'roster', plan: plan(true) }, { lane: 'daily', plan: plan(false) }];
      return [{ lane: isGroupAdmin(record, record.self) ? 'roster' : 'daily', plan: plan(false) }];
    },

    snapshotPlan(groupId) {
      const record = this.get(groupId);
      if (!record) throw new Error('no such group');
      const current = currentGroupEpoch(record);
      const held = record.snapshot;
      const fresh = held && Number(held.generation) === Number(current.generation) && held.kc !== true
        && held.admin instanceof Uint8Array && (sameKey(held.admin, record.self) || (record.owner instanceof Uint8Array && sameKey(held.admin, record.owner)))
        && Number(record.admitsSinceSnapshot ?? 0) < SNAPSHOT_MAX_ADMITS
        && (Number(current.epoch) - Number(held.epoch)) < SNAPSHOT_MAX_DAYS
        && !(isGroupOwner(record, record.self) && !(held.admin instanceof Uint8Array && sameKey(held.admin, record.self) && held.sealed === true
          && Number(held.at ?? 0) > becameOwnerAt(record)));
      if (fresh) return null;
      return groupCapsulePlan(rosterSnapshotPayload(record).length);
    },

    async ensureSnapshot(groupId) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupAdmin(record, record.self)) throw new Error('only an admin may take a snapshot');
      const current = currentGroupEpoch(record);
      const held = record.snapshot;
      const fresh = held && Number(held.generation) === Number(current.generation) && held.kc !== true
        && held.admin instanceof Uint8Array && (sameKey(held.admin, record.self) || (record.owner instanceof Uint8Array && sameKey(held.admin, record.owner)))
        && Number(record.admitsSinceSnapshot ?? 0) < SNAPSHOT_MAX_ADMITS
        && (Number(current.epoch) - Number(held.epoch)) < SNAPSHOT_MAX_DAYS
        && !(isGroupOwner(record, record.self) && !(held.admin instanceof Uint8Array && sameKey(held.admin, record.self) && held.sealed === true
          && Number(held.at ?? 0) > becameOwnerAt(record)));
      if (fresh) return record;
      return takeSnapshot(record);
    },

    async noteInvite(groupId, member) {
      const record = this.get(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupAdmin(record, record.self)) throw new Error('only an admin may invite');
      const state = currentGroupEpoch(record);
      const generation = member?.generation ?? state.generation;
      const epoch = member?.epoch ?? state.epoch;
      const underClaim = state?.speculative === true && Number(state.generation) === Number(generation);
      return persist(notePendingGroupInvite(record, { ...member, generation, epoch, at: now(), dayPrint: underClaim ? null : await dayPrintOf(record, generation, epoch) }));
    },

    async adopt(secret, { name = null, from = null, replacePending = false } = {}) {
      if (secret?.fromBackup === true && secret.snapshot && secret.head
        && groupEpochFromSeconds(now()) - Number(secret.snapshot.calm ?? secret.snapshot.epoch) > GROUP_ROSTER_HORIZON_DAYS - 7) secret = secret.head;
      if (secret?.fromBackup === true && secret.snapshot && !secret.head
        && groupEpochFromSeconds(now()) - Number(secret.snapshot.calm ?? secret.snapshot.epoch) > GROUP_ROSTER_HORIZON_DAYS - 7) secret = { ...secret, snapshot: null, ...(!secret.owner && !secret.root && /^[0-9a-f]{64}$/i.test(String(secret.inviter ?? '')) ? { owner: String(secret.inviter).toLowerCase() } : {}) };
      const groupId = unhexBytes(secret.groupId);
      const key = unhexBytes(secret.key);
      const today = groupEpochFromSeconds(now());
      if (!Number.isInteger(Number(secret.epoch)) || today - Number(secret.epoch) > GROUP_MAX_RATCHET_STEPS) {
        throw new RangeError(`the invite's epoch ${secret.epoch} is out of the ratchet's reach from ${today}`);
      }
      if (Number(secret.epoch) > today + 1) throw new RangeError(`the invite's epoch ${secret.epoch} is in the future`);
      {
        const held = records.get(hex(groupId));
        const fresh = await cardReplaces(held, secret, from, replacePending);
        if (held && !held.leftAt && !fresh && notLetIn(held) && Array.isArray(secret?.refused) && secret.refused.length > 0
          && (sameWalletAs(from, held.invitedFrom) || ownerWord(held, secret, from))) {
          await locked(hex(groupId), async () => {
            const current = records.get(hex(groupId));
            if (!current || current.leftAt || !notLetIn(current)) return;
            const union = [...new Set([...(current.cardRefused ?? []), ...secret.refused])].slice(-16);
            if (union.length > (current.cardRefused ?? []).length) await persist({ ...current, cardRefused: union });
          });
        }
        if (held && !held.leftAt && !fresh) return takeNewerGeneration(hex(groupId), secret, from);
      }
      const memberSeed = await seedOf(groupId);
      const self = groupMemberPublicKey(memberSeed);
      const generation = Number(secret.generation);
      if (!Number.isInteger(generation) || generation < 0) throw new RangeError(`the invite names no valid generation (${secret.generation})`);
      if (groupId.length !== GROUP_KEY_BYTES || key.length !== GROUP_KEY_BYTES) throw new RangeError('the invite carries no valid group id or day key');
      const rosterKey = secret.rosterKey ? unhexBytes(secret.rosterKey) : null;
      if (rosterKey && rosterKey.length !== GROUP_KEY_BYTES) throw new RangeError('the invite carries no valid roster key');
      const inviter = secret.inviter ? unhexBytes(secret.inviter) : null;
      if (inviter && !isValidGroupKey(inviter)) throw new RangeError('the invite names an inviter key that is not a point');
      if (secret.snapshot && !isValidGroupKey(unhexBytes(secret.snapshot.admin))) throw new RangeError('the invite points at a snapshot of no valid admin');
      const rootWire = isRootedGroupId(groupId) ? groupRootIn(secret.root) : null;
      let chainOwner = null;
      if (isRootedGroupId(groupId)) {
        const bytes = rootWire ? groupRootBytes(rootWire) : null;
        const keys = bytes ? await verifyGroupRoot({ groupId, founding: { foundingKey: bytes.foundingKey, founderKey: bytes.founderKey, signature: bytes.signature }, links: bytes.links }) : null;
        if (!keys) throw new RangeError('the card carries no chain of owners that checks for this room');
        chainOwner = keys[keys.length - 1];
      }
      const snapshot = secret.snapshot && Number.isSafeInteger(Number(secret.snapshot.epoch)) && Number(secret.snapshot.epoch) <= today + 1
        ? {
          epoch: Number(secret.snapshot.epoch), generation: Number(secret.snapshot.generation),
          admin: unhexBytes(secret.snapshot.admin), seq: Number(secret.snapshot.seq), parts: Number(secret.snapshot.parts), at: 0,
          ...(secret.fromBackup === true && secret.snapshot.reads && typeof secret.snapshot.reads === 'object' ? { reads: secret.snapshot.reads } : {}),
        }
        : null;
      const anchoredOwner = chainOwner ?? (secret.fromBackup === true && secret.owner ? unhexBytes(secret.owner) : null);
      const ownerSeat = anchoredOwner && isValidGroupKey(anchoredOwner) && !sameKey(anchoredOwner, self)
        ? {
          groupKey: anchoredOwner, wallet: typeof secret.ownerWallet === 'string' ? secret.ownerWallet : null, keyId: null, name: null,
          x25519PublicKey: null, mlKem768PublicKey: null, ...(isGroupPairPin(secret.ownerPin) ? { p: String(secret.ownerPin) } : {}),
        }
        : null;
      const record = createGroupRecord({
        founding: { groupId, key, epoch: Number(secret.epoch), generation, ...(rosterKey ? { rosterKey } : {}) },
        openedAt: now(),
        ...(secret.fromBackup === true ? { memberSince: Number(secret.joined ?? 0) > 0 ? Number(secret.joined) : Number(secret.epoch) * GROUP_EPOCH_SECONDS } : {}),
        name: secret.name ?? name,
        self,
        members: [
          ...(inviter && sameKey(inviter, self) ? [selfMember(self)]
            : inviter && !(ownerSeat && sameKey(inviter, ownerSeat.groupKey)) ? [{ groupKey: inviter, wallet: null, keyId: null, name: null, x25519PublicKey: null, mlKem768PublicKey: null }] : []),
          ...(ownerSeat ? [ownerSeat] : []),
        ],
        admins: [
          ...(chainOwner ? [chainOwner] : []),
          ...(inviter && !(chainOwner && sameKey(inviter, chainOwner)) ? [inviter] : []),
          ...(snapshot?.admin && !(inviter && sameKey(inviter, snapshot.admin)) && !(chainOwner && sameKey(chainOwner, snapshot.admin)) ? [snapshot.admin] : []),
          ...(secret.fromBackup === true && secret.snapshot && !chainOwner ? [] : (secret.admins ?? [])).map(unhexBytes).filter((a) => isValidGroupKey(a) && !(inviter && sameKey(inviter, a)) && !(snapshot?.admin && sameKey(snapshot.admin, a)) && !(chainOwner && sameKey(chainOwner, a))),
        ],
        ...(chainOwner ? { owner: chainOwner }
          : secret.fromBackup === true && secret.owner && isValidGroupKey(unhexBytes(secret.owner)) ? { owner: unhexBytes(secret.owner) } : {}),
      });
      const seeded = chainOwner ? { ...record, root: rootWire } : record;
      const planted = secret.fromBackup === true && secret.ownerSeal ? noteGroupOwnerSeal(seeded, sealIn(secret.ownerSeal)) : seeded;
      const id = hex(groupId);
      return locked(id, async () => {
        const meanwhile = records.get(id);
        const replacing = await cardReplaces(meanwhile, secret, from, replacePending);
        if (meanwhile && !meanwhile.leftAt && !replacing) return meanwhile;
        if (replacing && replacePending !== true) freshTaken.set(id, Number(freshTaken.get(id) ?? 0) + 1);
        if (meanwhile) {
          try { lane.forgetShards?.([...new Set([...(readAddresses.get(id) ?? []), ...Object.keys(meanwhile.seenSeq ?? {})])]); } catch (error) { note('forget', error); }
          readAddresses.delete(id);
        }
        return persist({
          ...planted,
          snapshot,
          snapshotApplied: !snapshot,
          rosterCursor: snapshot ? snapshot.epoch : today - GROUP_ROSTER_HORIZON_DAYS,
          ...(snapshot ? {} : { awaitingBase: true }),
          ...(secret.fromBackup === true && !snapshot ? { rosterUnread: true } : {}),
          ...(secret.fromBackup === true && typeof secret.entryFee === 'string' ? { entryFee: secret.entryFee } : {}),
          ...(secret.fromBackup !== true && inviter && !sameKey(inviter, self) ? { invitedBy: hex(inviter), ...(typeof from === 'string' && from ? { invitedFrom: from } : {}) } : {}),
          ...(cardMoment(secret) > 0 ? { cardAt: cardMoment(secret) } : {}),
          ...(secret.fromBackup !== true && Array.isArray(secret.refused) && secret.refused.length > 0 ? { cardRefused: [...new Set(secret.refused)].slice(-16) } : {}),
        });
      });
    },

    async takeFromBackup(secret) {
      const groupIdHex = String(secret?.groupId ?? '').toLowerCase();
      if (!HEX_KEY.test(groupIdHex) || !HEX_KEY.test(String(secret?.key ?? '')) || !HEX_KEY.test(String(secret?.rosterKey ?? ''))) return false;
      const generation = Number(secret.generation);
      const epoch = Number(secret.epoch);
      if (!Number.isSafeInteger(generation) || generation < 0 || !Number.isSafeInteger(epoch) || epoch < 0) return false;
      const readsOwnRekey = (record) => Boolean(groupRosterKeyFor(record, currentGroupEpoch(record)?.generation));
      const laterThan = (record) => { const head = currentGroupEpoch(record); return Boolean(head) && generation > Number(head.generation); };
      const before = records.get(groupIdHex);
      if (before?.leftAt && (laterThan(before) || Number(secret.joined ?? 0) > Number(before.leftAt))) { await this.adopt(secret); return true; }
      if (!before || before.leftAt || (laterThan(before) ? readsOwnRekey(before) : groupRosterKeyFor(before, generation))) return false;
      const horizon = groupEpochFromSeconds(now()) - GROUP_ROSTER_HORIZON_DAYS;
      return locked(groupIdHex, async () => {
        const held = records.get(groupIdHex);
        if (!held || held.leftAt) return false;
        if (laterThan(held)) {
          if (readsOwnRekey(held)) return false;
          const caught = catchUpGroupGeneration(held, { generation, epoch, key: unhexBytes(secret.key), rosterKey: unhexBytes(secret.rosterKey), snapshot: null });
          await persist({ ...caught, rosterCursor: horizon });
          return true;
        }
        if (groupRosterKeyFor(held, generation)) return false;
        const days = held.epochs.filter((e) => Number(e.generation) === generation).sort((a, b) => Number(a.epoch) - Number(b.epoch));
        if (days.length === 0) return false;
        try {
          const later = days.find((e) => Number(e.epoch) >= epoch);
          const [from, to, against] = later
            ? [{ key: unhexBytes(secret.key), epoch }, Number(later.epoch), later.key]
            : [{ key: days.at(-1).key, epoch: Number(days.at(-1).epoch) }, epoch, unhexBytes(secret.key)];
          const walked = await groupEpochAt({ groupId: held.groupId, key: from.key, epoch: from.epoch, generation }, to);
          if (hex(walked.key) !== hex(against)) {
            note('backup roster key', new Error(`the backup's chain for generation ${generation} is not the one this room holds`));
            return false;
          }
        } catch (error) {
          note('backup roster key', error);
          return false;
        }
        await persist({
          ...noteGroupRosterKey(held, generation, unhexBytes(secret.rosterKey)),
          rosterCursor: Math.min(Number(held.rosterCursor ?? horizon), horizon),
        });
        return true;
      });
    },

    async askTokenFor(groupId) {
      const bytes = unhexBytes(groupId);
      if (bytes.length !== 32) throw new RangeError('a request needs a group id');
      const memberSeed = await seedOf(bytes);
      return encodeGroupJoinToken({
        groupId: bytes,
        groupKey: await this.memberKeyFor(groupId),
        wallet: identity.wallet ?? '',
        keyId: identity.keyId ?? '',
        name: identity.name ?? null,
        x25519PublicKey: identity.x25519PublicKey ?? null,
        mlKem768PublicKey: identity.mlKem768PublicKey ?? null,
        signature: signGroupJoin({ memberSeed, groupId: bytes, wallet: identity.wallet ?? '', x25519PublicKey: identity.x25519PublicKey ?? null, mlKem768PublicKey: identity.mlKem768PublicKey ?? null }),
      });
    },

    async memberKeyFor(groupId) {
      const bytes = unhexBytes(groupId);
      if (bytes.length !== 32) throw new RangeError('a member key needs a group id');
      return groupMemberPublicKey(await groupMemberSeed({ vaultSeed: identity.vaultSeed, groupId: bytes }));
    },

    joinTokenFor(groupId) {
      const record = this.get(groupId);
      if (!record) throw new Error('no such group');
      const memberSeed = memberSeeds.get(hex(record.groupId)) ?? null;
      const signature = memberSeed && record.self instanceof Uint8Array && sameKey(groupMemberPublicKey(memberSeed), record.self)
        ? signGroupJoin({ memberSeed, groupId: record.groupId, wallet: identity.wallet ?? '', x25519PublicKey: identity.x25519PublicKey ?? null, mlKem768PublicKey: identity.mlKem768PublicKey ?? null })
        : null;
      return encodeGroupJoinToken({
        groupId: record.groupId,
        groupKey: record.self,
        wallet: identity.wallet ?? '',
        keyId: identity.keyId ?? '',
        name: identity.name ?? null,
        x25519PublicKey: identity.x25519PublicKey ?? null,
        mlKem768PublicKey: identity.mlKem768PublicKey ?? null,
        signature,
        heldGeneration: Number(currentGroupEpoch(record)?.generation ?? 0),
        unjudged: unjudgedDigests(record),
        ...(currentGroupEpoch(record)?.key instanceof Uint8Array ? {
          heldKey: groupDayPrint(record.groupId, currentGroupEpoch(record).generation, groupRosterKeyFor(record, currentGroupEpoch(record).generation), currentGroupEpoch(record).epoch, currentGroupEpoch(record).key),
          heldEpoch: Number(currentGroupEpoch(record).epoch),
        } : {}),
      });
    },

    mayAnswer(groupId, wallet, secret = null) {
      const record = this.get(groupId);
      if (!record || record.leftAt || typeof wallet !== 'string' || wallet.length === 0) return false;
      return sameWalletAs(wallet, record.invitedFrom) || ownerWord(record, secret, wallet) || Boolean(groupAdminByWallet(record, wallet, walletsMatch));
    },

    async noteCandidate(groupId, candidate) {
      const record = this.get(groupId);
      if (!record) return null;
      if (record.leftAt) return record;
      if (!isGroupAdmin(record, record.self)) return record;
      if (!isValidGroupKey(candidate?.groupKey)) { note('candidate', new RangeError('join token key is not a curve point')); return record; }
      if (!isValidMemberKeys(candidate)) { note('candidate', new RangeError('join token KeyShard keys cannot be wrapped to')); return record; }
      const wallet = candidate.wallet ? String(candidate.wallet) : '';
      if (!wallet || !(candidate.signature instanceof Uint8Array) || !verifyGroupJoin({
        groupId: record.groupId, groupKey: candidate.groupKey, wallet,
        x25519PublicKey: candidate.x25519PublicKey ?? null, mlKem768PublicKey: candidate.mlKem768PublicKey ?? null, signature: candidate.signature,
      })) return record;
      candidate = { ...candidate, signed: true };
      const tokenAt = Number(candidate?.tokenAt ?? 0);
      const invite = matchPendingGroupInvite(record, candidate);
      if (requestSpent(record, candidate.groupKey, tokenAt, invite)) return record;
      if (invite) {
        try {
          const admitted = await admitUnlocked(hex(record.groupId), [candidate]);
          if (!groupMember(admitted, candidate.groupKey)) return admitted;
          return persist(clearPendingGroupInvite(admitted, matchPendingGroupInvite(admitted, candidate) ?? invite));
        } catch (error) {
          note('auto-admit', error);
          return noteWaiting(this.get(groupId) ?? record, candidate);
        }
      }
      if (groupEntryFeeIn(record.entryFee) !== null) {
        const held = (record.candidates ?? []).find((c) => sameKey(c.groupKey, candidate.groupKey));
        if (held && (held.paid === true || held.declined === true)) return noteWaiting(record, candidate, { paid: held.paid });
        if (held && held.paid === false && !(tokenAt > Number(held.at ?? 0)) && now() - Number(held.at ?? 0) > ENTRY_RECHECK_S) return noteWaiting(record, candidate, { paid: held.paid });
        if (held && !entryCheckDue(record, candidate)) return noteWaiting(record, candidate, { paid: held.paid });
        const verdict = await verifyEntryPayment(record, candidate);
        return noteWaiting(record, candidate, { paid: verdict?.paid === true ? true : verdict ? false : null });
      }
      return noteWaiting(record, candidate);
    },

    async checkEntryPayment(groupId, groupKey) {
      const record = this.get(groupId);
      if (!record || record.leftAt || groupEntryFeeIn(record.entryFee) === null || !isGroupAdmin(record, record.self)) return null;
      const waiting = (record.candidates ?? []).find((c) => sameKey(c.groupKey, groupKey));
      if (!waiting) return null;
      const question = entryQuestionOf(record, waiting);
      const verdict = await verifyEntryPayment(record, waiting);
      const id = hex(record.groupId);
      await locked(id, async () => {
        const current = records.get(id);
        const held = (current?.candidates ?? []).find((c) => sameKey(c.groupKey, groupKey));
        if (!current || !held || !verdict || groupMember(current, groupKey) || entryQuestionOf(current, held) !== question) return;
        await noteWaiting(current, held, { paid: verdict.paid === true });
      });
      return verdict ? verdict.paid === true : null;
    },

    async declineCandidate(groupId, groupKey) {
      const record = this.get(groupId);
      if (!record) return null;
      if (!isGroupAdmin(record, record.self)) throw new Error('only an admin may decline');
      const next = declineGroupCandidate(record, groupKey);
      if (next === record) return record;
      if (requests) {
        try {
          await requests.add(hex(record.groupId), serializeGroupCandidate(next.candidates.find((c) => sameKey(c.groupKey, groupKey))));
        } catch (error) { note('requests', error); }
      }
      return remember(next);
    },

    async setEntryFee(groupId, entryFee) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupOwner(record, record.self)) throw new Error('only the owner sets the entry fee');
      const next = groupEntryFeeIn(entryFee);
      if (entryFee !== null && entryFee !== undefined && String(entryFee) !== '0' && next === null) throw new RangeError('an entry fee is a positive number of atomic ATH');
      if (next !== null && BigInt(next) < 2n) throw new RangeError('an entry fee is at least two atomic units — one cannot be split');
      if (next !== null && !identity.wallet) throw new Error('a priced room needs the owner\'s wallet');
      if (next === groupEntryFeeIn(record.entryFee)) return record;
      const profile = await publishRoster(record, GROUP_KIND.PROFILE, encodeGroupProfile({ entryFee: next, sentAt: now() }));
      await sendOrLanded(profile.messages, profile.route);
      return persist(notePendingControl(noteGroupSeq({ ...profile.record, entryFee: next }, { ...profile.state, seq: profile.lastSeq }), {
        kind: GROUP_KIND.PROFILE, epoch: profile.state.epoch, generation: profile.state.generation, seq: profile.firstSeq, at: now(),
        revert: { entryFee: record.entryFee ?? null },
      }));
    },

    async say(groupId, text, { replyTo = null, onSealed = null } = {}) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      {
        const head = currentGroupEpoch(record);
        if (head?.speculative === true && pendingGroupRekeys(record).some((r) => Number(r.generation) === Number(head.generation)
          && Number(r.stamp?.[0]) % GROUP_EPOCH_SECONDS === 0)) {
          const waiting = new Error('a key change is waiting to be judged');
          waiting.code = 'GROUP_ROOM_BEHIND';
          throw waiting;
        }
      }
      if ((record.lostRetry ?? []).some((e) => Number(e?.[2] ?? 0) > 0)) {
        const waiting = new Error('a removal is waiting to be made again');
        waiting.code = 'GROUP_ROOM_BEHIND';
        throw waiting;
      }
      if (isGroupMuted(record, record.self)) throw new Error('an admin has muted this device in the room');
      refuseMovedGeneration(record.groupId, groupEpochFromSeconds(now()));
      if (Number(record.rosterCursor ?? 0) < groupEpochFromSeconds(now())) {
        const behind = new Error('the room has not read its roster up to today');
        behind.code = 'GROUP_ROOM_BEHIND';
        throw behind;
      }
      if (!groupMember(record, record.self)) {
        const waiting = new Error('no admin has let this device into the room yet');
        waiting.code = 'GROUP_NOT_LET_IN';
        throw waiting;
      }
      const payload = encodeGroupText({ text, replyTo, sentAt: now() });
      const { messages, firstSeq, lastSeq, state, record: floored, route } = await publish(record, GROUP_KIND.TEXT, payload, { floorEveryTime: true });
      const claimed = await persist(noteGroupSeq(floored, { ...state, seq: lastSeq }));
      if (typeof onSealed === 'function') await onSealed({ epoch: state.epoch, generation: state.generation, firstSeq, lastSeq, self: record.self });
      await sendOrLanded(messages, route);
      return { record: claimed, epoch: state.epoch, generation: state.generation, firstSeq, lastSeq };
    },

    async leave(groupId) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      if (record.leftAt) return record;
      if (isGroupAdmin(record, record.self) && record.admins.length <= 1 && record.members.length > 1) {
        throw new RangeError('the only admin cannot leave while others remain — name another admin first');
      }
      if (isGroupOwner(record, record.self) && record.members.length > 1) {
        throw new RangeError('the owner hands the group on before leaving');
      }
      return writeOwnLeave(record);
    },

    plan(groupId, victimGroupKey) {
      const record = this.get(groupId);
      if (!record) throw new Error('no such group');
      const plan = groupRemovalPlan(record, victimGroupKey);
      const envelopeBytes = groupRekeyEnvelopeBytes(plan.wrappable.length);
      const sized = (envelope) => groupCapsulePlan(encodeGroupRemove({
        groupKey: victimGroupKey, generation: plan.generation, envelope, sentAt: now(),
      }).length);
      return {
        ...plan,
        envelopeBytes,
        capsules: sized(new Uint8Array(envelopeBytes)),
        snapshotCapsules: (() => { try { return groupCapsulePlan(rosterSnapshotPayload({ ...record, members: plan.stays }).length); } catch { return null; } })(),
      };
    },

    async remove(groupId, victimGroupKey) {
      const cutReading = true;
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupAdmin(record, record.self)) throw new Error('only an admin may remove');
      if (isGroupOwner(record, victimGroupKey)) throw new RangeError('the owner cannot be removed — hand the group on first');
      refuseUnreadRoom(record);
      if ((record.pendingControl ?? []).some((pc) => Number(pc.kind) !== GROUP_KIND.ROSTER && !(Number(pc.kind) === GROUP_KIND.REMOVE && pc.rekey))) {
        const inFlight = new Error('a write of this device is not read back yet');
        inFlight.code = 'GROUP_ROOM_BEHIND';
        throw inFlight;
      }
      if (isGroupAdmin(record, victimGroupKey) && record.admins.length <= 1) throw new RangeError('the last admin cannot be removed');
      const fromOwner = record.owner ? sameKey(record.owner, record.self) : isGroupAdmin(record, record.self);
      if (isGroupAdmin(record, victimGroupKey) && !fromOwner) throw new Error('only the owner removes an admin');
      const plan = groupRemovalPlan(record, victimGroupKey);
      const sealedTo = new Set(plan.wrappable.map((m) => hex(m.groupKey)));
      const unreachable = groupRekeyNeed(record, { victim: victimGroupKey }).filter((id) => !sealedTo.has(id));
      if (cutReading && unreachable.length > 0) {
        const incomplete = new Error(`the key pairs of ${unreachable.length} members are not known on this device yet`);
        incomplete.code = 'GROUP_ROOM_BEHIND';
        throw incomplete;
      }
      let envelope = null;
      let rekeyed = null;
      if (cutReading) {
        const current = currentGroupEpoch(record);
        rekeyed = await rekeyGroup({
          groupId: record.groupId, entropy: randomEntropy(random), createdAtSec: current.epoch * GROUP_EPOCH_SECONDS, generation: plan.generation,
        });
        envelope = await sealGroupRekeyEnvelope({
          groupId: record.groupId, generation: plan.generation, newKey: rekeyed.key, members: plan.wrappable,
          onSkipped: (member, error) => note(`rekey skipped ${hex(member.groupKey ?? new Uint8Array())}`, error),
        });
      }
      const payload = encodeGroupRemove({
        groupKey: victimGroupKey, generation: plan.generation, envelope, sentAt: now(),
      });
      const victim = groupMember(record, victimGroupKey);
      const victimWasAdmin = isGroupAdmin(record, victimGroupKey);
      const { messages, firstSeq, lastSeq: seq, state, record: floored, route } = await publishRoster(record, GROUP_KIND.REMOVE, payload);
      await sendOrLanded(messages, route);
      let next = noteGroupSeq({
        ...floored, members: plan.stays, admins: floored.admins.filter((a) => !sameKey(a, victimGroupKey)),
        removals: noteGroupRemoval(floored.removals, hex(victimGroupKey), now()),
      }, { ...state, seq });
      if (rekeyed) {
        next = adoptGroupGeneration(next, { epoch: rekeyed.epoch, generation: rekeyed.generation, key: rekeyed.key, speculative: true });
        next = noteGroupRekeyKey(next, rekeyed.generation, rekeyed.key, rekeyed.epoch);
        next = noteGroupRosterKey(next, rekeyed.generation, rekeyed.rosterKey);
        next = { ...next, snapshot: null, admitsSinceSnapshot: 0, rosterCursor: rekeyed.epoch };
      }
      next = notePendingControl(next, {
        kind: GROUP_KIND.REMOVE, epoch: state.epoch, generation: state.generation, seq: firstSeq, at: now(),
        victim: victim ? memberForLog(victim) : null, victimWasAdmin,
        rekey: rekeyed ? { epoch: rekeyed.epoch, generation: rekeyed.generation, key: hex(rekeyed.key) } : null,
        revert: { snapshot: snapshotForRevert(record.snapshot), admitsSinceSnapshot: Number(record.admitsSinceSnapshot ?? 0), rosterCursor: record.rosterCursor ?? null, removals: { ...(record.removals ?? {}) } },
      });
      if (victim) next = groupPinGone(next, [victim], now());
      next = await persist(next);
      if (!rekeyed) return next;
      try { return await takeSnapshot(next, { claimRoster: true }); } catch (error) { note('the new generation\'s roster', error); return next; }
    },

    async ackLeaves(groupId) {
      let record = await getFresh(groupId);
      if (!record || record.leftAt || !isGroupAdmin(record, record.self)) return record;
      if (lastReadClean.get(hex(record.groupId)) !== true) return record;
      const owner = isGroupOwner(record, record.self);
      const due = Object.entries(record.leaving ?? {})
        .filter(([id]) => groupMember(record, unhexBytes(id)) && !(record.owner && hex(record.owner) === id))
        .filter(([id, at]) => owner || (!isGroupAdmin(record, unhexBytes(id)) && now() - Number(at) > 86_400))
        .filter(([id]) => Number(ackInFlight.get(`${groupId}.${id}`) ?? 0) < now() - 600)
        .sort(([, x], [, y]) => x - y);
      return writeLeavesDown(record, due);
    },

    leaveWaitingOf(groupId, wallet) {
      const due = leavesWaitingUnder(this.get(groupId), wallet);
      return due.length > 0 ? { groupKey: unhexBytes(due[0][0]), at: due[0][1], count: due.length } : null;
    },
    leaveWriteDownPlans(groupId, wallet) {
      const record = this.get(groupId);
      return leaveRowsOf(record, leavesWaitingUnder(record, wallet)).map(([, payload]) => groupCapsulePlan(payload.length));
    },
    async writeDownLeaveOf(groupId, wallet) {
      const record = await getFresh(groupId);
      const due = leavesWaitingUnder(record, wallet);
      if (due.length === 0) return record;
      try { return await writeLeavesDown(record, due); } catch (error) { note('the leave of a person invited back', error); return records.get(hex(record.groupId)) ?? record; }
    },

    async setAdmins(groupId, admins) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupOwner(record, record.self)) {
        throw new Error('only the owner may name admins');
      }
      if (!Array.isArray(admins) || admins.length === 0) throw new RangeError('a group needs at least one admin');
      for (const admin of admins) {
        if (!record.members.some((m) => sameKey(m.groupKey, admin))) throw new RangeError('an admin must be a member');
      }
      const owner = groupOwnerKey(record);
      if (owner && !admins.some((a) => sameKey(a, owner))) {
        throw new RangeError('the owner must stay an admin');
      }
      const payload = encodeGroupAdmins({ admins, owner: owner ?? null, sentAt: now(), ownerSeal: sealOf(record) });
      const { messages, firstSeq, lastSeq: seq, state, record: floored, route } = await publishRoster(record, GROUP_KIND.ADMIN, payload);
      await sendOrLanded(messages, route);
      const roomId = hex(record.groupId);
      adminsWritten.set(roomId, (adminsWritten.get(roomId) ?? 0) + 1);
      lastReadClean.set(roomId, false);
      return persist(notePendingControl(noteGroupSeq({ ...floored, admins: admins.map((a) => a) }, { ...state, seq }), {
        kind: GROUP_KIND.ADMIN, epoch: state.epoch, generation: state.generation, seq: firstSeq, at: now(),
        revert: { admins: record.admins.map(hex) },
      }));
    },

    async transferOwnership(groupId, newOwnerKey) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      const owner = groupOwnerKey(record);
      if (!owner) throw new RangeError('this group has no owner to hand on');
      if (!sameKey(owner, record.self)) throw new Error('only the owner may hand the group on');
      if (!isValidGroupKey(newOwnerKey)) throw new RangeError('the new owner is not a valid key');
      if (!record.members.some((m) => sameKey(m.groupKey, newOwnerKey))) {
        throw new RangeError('the new owner must be a member');
      }
      if (sameKey(owner, newOwnerKey)) return record;
      const admins = record.admins.some((a) => sameKey(a, newOwnerKey))
        ? record.admins.map((a) => a)
        : [...record.admins, newOwnerKey];
      const keys = groupRootKeys(record);
      const link = keys ? hex(signGroupOwnerLink({ memberSeed: await seedOf(record.groupId), groupId: record.groupId, index: keys.length, nextKey: newOwnerKey })) : null;
      const payload = encodeGroupAdmins({ admins, owner: newOwnerKey, sentAt: now(), link });
      const { messages, firstSeq, lastSeq: seq, state, route, record: floored } = await publishRoster(record, GROUP_KIND.ADMIN, payload);
      await sendOrLanded(messages, route);
      return persist(notePendingControl(
        noteGroupSeq({ ...floored, admins, owner: newOwnerKey }, { ...state, seq }),
        {
          kind: GROUP_KIND.ADMIN, epoch: state.epoch, generation: state.generation, seq: firstSeq, at: now(),
          revert: { admins: record.admins.map(hex), owner: hex(owner) },
        },
      ));
    },

    async admit(groupId, candidates) {
      let record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupAdmin(record, record.self)) throw new Error('only an admin may admit');
      const owner = isGroupOwner(record, record.self);
      const writeDown = (candidates ?? []).filter((c) => c?.groupKey instanceof Uint8Array && Number(record.leaving?.[hex(c.groupKey)] ?? 0) > 0
        && groupMember(record, c.groupKey) && !(record.owner && sameKey(record.owner, c.groupKey)) && (owner || !isGroupAdmin(record, c.groupKey)));
      if (writeDown.length > 0) record = await writeLeavesDown(record, writeDown.map((c) => [hex(c.groupKey), Number(record.leaving[hex(c.groupKey)])]));
      const added = [];
      let full = false;
      const reinvited = [];
      const withdrawn = [];
      const reinvite = async (base, list) => {
        const head = currentGroupEpoch(base);
        const print = rosterPrintOf(base, Number(head?.generation ?? 0));
        let next = base;
        const sent = [];
        for (const c of list) {
          const held = matchPendingGroupInvite(next, c);
          if (freshInviteWaits(next, held)) continue;
          const chainAfter = held ? Math.max(Number.isSafeInteger(c.heldGeneration) ? c.heldGeneration : 0, Number(held.generation ?? 0)) : null;
          if (held) next = clearPendingGroupInvite(next, held);
          next = notePendingGroupInvite(next, {
            wallet: c.wallet ?? null, keyId: c.keyId ?? null, name: c.name ?? null, at: now(),
            generation: Number(head?.generation ?? 0), epoch: Number(head?.epoch ?? 0), print, re: true,
            dayPrint: await dayPrintOf(next, Number(head?.generation ?? 0), Number(head?.epoch ?? 0)),
          });
          sent.push({ ...c, chainAfter });
        }
        if (sent.length === 0) return base;
        const stored = await persist(noteGroupAccessOwed(next, sent.map((c) => ({ ...c, reinvite: true })), now()));
        nudgeAdmitted(stored.groupId);
        return stored;
      };
      for (const candidate of candidates) {
        if (!isValidGroupKey(candidate.groupKey)) { note('admit', new RangeError('candidate key is not a curve point')); continue; }
        if (!groupMemberKeysWrappable(candidate)) { note('admit', new RangeError('candidate KeyShard keys cannot be wrapped to')); continue; }
        if (record.members.some((m) => sameKey(m.groupKey, candidate.groupKey)) && !record.leaving?.[hex(candidate.groupKey)]) continue;
        if (record.members.length + added.filter((m) => !record.members.some((s) => sameKey(s.groupKey, m.groupKey))).length >= GROUP_MEMBERS_MAX
          && !record.members.some((m) => sameKey(m.groupKey, candidate.groupKey))) { full = true; continue; }
        if (added.some((m) => sameKey(m.groupKey, candidate.groupKey))) continue;
        if (!groupMember(record, candidate.groupKey) && freshInviteWaits(record, matchPendingGroupInvite(record, candidate)) && !(await answerOnTheKey(record, candidate))) continue;
        const askedAt = Number(candidate.tokenAt ?? 0) > 0 ? groupCandidateAskedAt(candidate) : 0;
        const leftAt = askedAt > 0 && !groupMember(record, candidate.groupKey) ? await leftSince(record, candidate.groupKey, askedAt, candidate.heldGeneration ?? null) : 0;
        if (leftAt > 0) {
          withdrawn.push({ candidate, leftAt });
          continue;
        }
        if (!(await answerOnTheKey(record, candidate))) {
          if (!reinvited.some((m) => sameKey(m.groupKey, candidate.groupKey))) reinvited.push(candidate);
          continue;
        }
        added.push({
          groupKey: candidate.groupKey,
          wallet: candidate.wallet ?? null,
          keyId: candidate.keyId ?? null,
          name: candidate.name ?? null,
          x25519PublicKey: candidate.x25519PublicKey ?? null,
          mlKem768PublicKey: candidate.mlKem768PublicKey ?? null,
        });
      }
      if (added.length === 0 && reinvited.length === 0 && full) { const error = new Error('the room is full'); error.code = 'GROUP_ROOM_FULL'; throw error; }
      if (reinvited.length > 0 && (Number(record.rosterCursor ?? 0) < groupEpochFromSeconds(now()) || claimWaits(record))) {
        const waiting = new Error('a key change is waiting to be judged');
        waiting.code = 'GROUP_ROOM_BEHIND';
        throw waiting;
      }
      if (withdrawn.length > 0) {
        const gone = (c) => withdrawn.some((w) => sameKey(w.candidate.groupKey, c.groupKey));
        if (requests) for (const w of withdrawn) { try { await requests.remove(hex(record.groupId), hex(w.candidate.groupKey)); } catch (error) { note('requests', error); } }
        const withdrawnAt = { ...(record.withdrawnAt ?? {}) };
        for (const w of withdrawn) withdrawnAt[hex(w.candidate.groupKey)] = Math.max(Number(withdrawnAt[hex(w.candidate.groupKey)] ?? 0), w.leftAt);
        let next = { ...record, candidates: (record.candidates ?? []).filter((c) => !gone(c)), withdrawnAt };
        for (const w of withdrawn) {
          const invite = matchPendingGroupInvite(next, w.candidate);
          if (invite && Number(invite.again ?? invite.at ?? 0) <= w.leftAt) next = clearPendingGroupInvite(next, invite);
        }
        record = await persist(next);
      }
      if (added.length === 0) return reinvited.length > 0 ? reinvite(record, reinvited) : record;
      const asked = added.map((m) => groupCandidateAskedAt(candidates.find((c) => c?.groupKey instanceof Uint8Array && sameKey(c.groupKey, m.groupKey)) ?? null));
      const payload = encodeGroupAdmit({ members: added, sentAt: now(), asOf: record.rosterSeen ?? {}, asked });
      const { messages, firstSeq, lastSeq: seq, state, record: floored, route } = await publishRoster(record, GROUP_KIND.ADMIT, payload);
      await sendOrLanded(messages, route);
      const owed = added.filter((m) => !Number.isSafeInteger(candidates.find((c) => sameKey(c.groupKey, m.groupKey))?.heldGeneration));
      const members = [...floored.members, ...added.filter((m) => !floored.members.some((s) => sameKey(s.groupKey, m.groupKey)))];
      const leaving = Object.fromEntries(Object.entries(floored.leaving ?? {}).filter(([id]) => !added.some((m) => hex(m.groupKey) === id)));
      const waiting = (floored.candidates ?? []).filter((c) => !members.some((m) => sameKey(m.groupKey, c.groupKey)));
      if (requests) {
        for (const seated of added) {
          try { await requests.remove(hex(floored.groupId), hex(seated.groupKey)); } catch (error) { note('requests', error); }
        }
      }
      const owedBefore = (floored.accessOwed ?? []).filter((o) => !(o.reinvite === true && added.some((m) => hex(m.groupKey) === o.groupKey)));
      const admitted = await persist(notePendingControl(noteGroupSeq(noteGroupAccessOwed({
        ...floored, accessOwed: owedBefore, members, candidates: waiting, leaving,
        admittedHere: [...(floored.admittedHere ?? []), ...added.map((m) => hex(m.groupKey))].slice(-256),
        admitsSinceSnapshot: Number(floored.admitsSinceSnapshot ?? 0) + added.length,
      }, owed, now()), { ...state, seq }), {
        kind: GROUP_KIND.ADMIT, epoch: state.epoch, generation: state.generation, seq: firstSeq, at: now(),
        members: added.map(memberForLog), revert: {},
      }));
      if (owed.length > 0) nudgeAdmitted(admitted.groupId);
      return reinvited.length > 0 ? reinvite(admitted, reinvited) : admitted;
    },

    async setAvatar(groupId, { bytes, width = 0, height = 0 }) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupAdmin(record, record.self)) throw new Error('only an admin may set the picture');
      const epoch = currentGroupEpoch(record).epoch;
      const payload = encodeGroupAvatar({ bytes, width, height, sentAt: now() });
      const secretBytes = randomEntropy(random);
      const { doorFor, unrouteAll } = sharedDoor(record.groupId);
      let picture;
      let profile;
      let avatar;
      try {
        picture = await publishAvatar(record, epoch, payload, 1, secretBytes, await doorFor(epoch));
        const hash = await groupAvatarHash(bytes);
        avatar = { epoch, seq: 1, parts: picture.count, hash, width: Number(width) || 0, height: Number(height) || 0, key: hex(secretBytes) };
        const withPointer = { ...record, avatar };
        profile = await publishRoster(withPointer, GROUP_KIND.PROFILE, encodeGroupProfile({ avatar, sentAt: now() }), { doorFor });
      } catch (error) {
        unrouteAll();
        throw error;
      }
      await sendOrLanded([...picture.messages, ...profile.messages], profile.route);
      return persist(notePendingControl(noteGroupSeq(profile.record, { ...profile.state, seq: profile.lastSeq }), {
        kind: GROUP_KIND.PROFILE, epoch: profile.state.epoch, generation: profile.state.generation, seq: profile.firstSeq, at: now(),
        revert: { avatar: record.avatar ?? null },
      }));
    },

    async setName(groupId, name) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupAdmin(record, record.self)) throw new Error('only an admin may rename the room');
      const next = String(name ?? '').trim();
      if (!next) throw new RangeError('a room needs a name');
      if (next === record.name) return record;
      const profile = await publishRoster(record, GROUP_KIND.PROFILE, encodeGroupProfile({ name: next, sentAt: now() }));
      await sendOrLanded(profile.messages, profile.route);
      return persist(notePendingControl(noteGroupSeq({ ...profile.record, name: next }, { ...profile.state, seq: profile.lastSeq }), {
        kind: GROUP_KIND.PROFILE, epoch: profile.state.epoch, generation: profile.state.generation, seq: profile.firstSeq, at: now(),
        revert: { name: record.name ?? null },
      }));
    },

    async mute(groupId, target, { lift = false } = {}) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupAdmin(record, record.self)) throw new Error('only an admin may mute');
      if (!isValidGroupKey(target)) throw new RangeError('the target is not a member key');
      if (!lift && !groupMember(record, target)) throw new RangeError('the target is not a member');
      if (!lift) {
        if (isGroupOwner(record, target)) throw new Error('the owner cannot be muted');
        if (isGroupAdmin(record, target) && !isGroupOwner(record, record.self)) throw new Error('only the owner mutes an admin');
      }
      if (isGroupMuted(record, target) === !lift) return record;
      const published = await publishRoster(record, GROUP_KIND.MUTE, encodeGroupMute({ groupKey: target, lift, sentAt: now() }));
      await sendOrLanded(published.messages, published.route);
      const muted = lift ? (record.muted ?? []).filter((m) => !sameKey(m, target)) : [...(record.muted ?? []), target];
      const written = notePendingControl(noteGroupSeq({ ...published.record, muted }, { ...published.state, seq: published.lastSeq }), {
        kind: GROUP_KIND.MUTE, epoch: published.state.epoch, generation: published.state.generation, seq: published.firstSeq, at: now(),
        revert: { muted: (record.muted ?? []).map(hex) },
      });
      return persist(lift ? await forgetLiftedLanes(written, { members: [target] }) : written);
    },

    async hide(groupId, key, { lift = false, excerpt = '' } = {}) {
      const record = await getFresh(groupId);
      if (!record) throw new Error('no such group');
      refuseLeft(record);
      if (!isGroupAdmin(record, record.self)) throw new Error('only an admin may hide a message');
      if (!isGroupRowKey(key)) throw new RangeError('a hidden row is named by its key');
      if (Boolean(record.hidden?.[key]) === !lift) return record;
      const published = await publishRoster(record, GROUP_KIND.HIDE, encodeGroupHide({ key, lift, excerpt, sentAt: now() }));
      await sendOrLanded(published.messages, published.route);
      const hidden = { ...(record.hidden ?? {}) };
      if (lift) delete hidden[key]; else hidden[key] = { at: now(), excerpt: groupExcerptIn(excerpt) };
      const written = notePendingControl(noteGroupSeq({ ...published.record, hidden }, { ...published.state, seq: published.lastSeq }), {
        kind: GROUP_KIND.HIDE, epoch: published.state.epoch, generation: published.state.generation, seq: published.firstSeq, at: now(),
        revert: { hidden: { ...(record.hidden ?? {}) } },
      });
      return persist(lift ? await forgetLiftedLanes(written, { rows: [key] }) : written);
    },

    avatarPlan(groupId, byteLength) {
      const record = this.get(groupId);
      if (!record) throw new Error('no such group');
      const picture = groupCapsulePlan(GROUP_AVATAR_HEADER_BYTES + Number(byteLength ?? 0));
      const pointer = { epoch: 0, seq: 0, parts: picture.count, hash: '00'.repeat(32), width: 0, height: 0, key: 'ff'.repeat(32) };
      const profile = groupCapsulePlan(encodeGroupProfile({ avatar: pointer, sentAt: now() }).length);
      return { picture, profile, count: picture.count + profile.count, parts: [...picture.parts, ...profile.parts] };
    },

    async avatar(groupId) {
      const record = this.get(groupId);
      if (!record?.avatar) return null;
      return lane.readAvatar({
        groupId: record.groupId, pointer: record.avatar, states: null,
        ...(boundary === undefined ? {} : { boundary }),
      });
    },

    async sync({ groupIds = null, deliver = null } = {}) {
      const out = [];
      for (const record of [...records.values()]) {
        const id = hex(record.groupId);
        if (groupIds && !groupIds.includes(id)) continue;
        const generationBefore = Number(currentGroupEpoch(records.get(id) ?? record)?.generation ?? 0);
        out.push(...await passRoom(id, deliver));
        for (let hop = 0, seen = generationBefore; hop < 8; hop += 1) {
          const held = records.get(id);
          const generation = Number(held ? currentGroupEpoch(held)?.generation ?? 0 : 0);
          const deferred = (held?.lostRetry ?? []).some((e) => Number(e?.[2] ?? 0) > 0);
          if (!held || (held.leftAt && !ownLeaveUnlanded(held)) || !(generation > seen || (deferred && !held.leftAt))) break;
          seen = Math.max(seen, generation);
          out.push(...await passRoom(id, deliver));
        }
        await admitParked(id);
        if (handoversWaiting.has(id)) await retryWaitingHandovers(id);
      }
      return out;
    },
  };

  admitUnlocked = api.admit;
  removeUnlocked = api.remove;
  const PRICED_OPERATIONS = new Set(['say', 'leave', 'remove', 'admit', 'setAdmins', 'transferOwnership', 'ensureSnapshot', 'setAvatar', 'mute', 'hide', 'setName', 'setEntryFee', 'writeDownLeaveOf']);
  for (const name of ['say', 'leave', 'remove', 'admit', 'setAdmins', 'transferOwnership', 'noteInvite', 'ensureSnapshot', 'setAvatar', 'noteCandidate', 'mute', 'hide', 'setName', 'setEntryFee', 'noteAccessSent', 'declineCandidate', 'ackLeaves', 'writeDownLeaveOf']) {
    const inner = api[name];
    if (!PRICED_OPERATIONS.has(name)) { api[name] = (groupId, ...rest) => locked(groupId, () => inner.call(api, groupId, ...rest)); continue; }
    api[name] = (groupId, ...rest) => {
      const asked = generationForEpochAt(Math.floor(Number(now()) / 86_400), boundary);
      const run = () => locked(groupId, async () => {
        const key = opKey(groupId);
        askedGeneration.set(key, asked);
        try { return await inner.call(api, groupId, ...rest); } finally { askedGeneration.delete(key); }
      });
      return run();
    };
  }
  return api;
}

export { groupEpochFromSeconds };
