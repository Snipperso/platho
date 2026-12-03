
import { GROUP_KIND, groupEntryFeeIn, groupHiddenIn, groupNameIn, groupRemovalsIn, isGroupRowKey, isValidMemberKeys, groupMemberKeysWrappable,
  groupRootIn, groupRootBytes } from './group-protocol.mjs?v=58';
import { sha256Sync } from './crypto/platho-crypto.mjs?v=32';
import { advanceGroupEpoch, groupEpochFromSeconds, isValidGroupKey, GROUP_MAX_RATCHET_STEPS, GROUP_EPOCH_SECONDS, verifyGroupOwnerSeal,
  groupOwnerChainKeys, verifyGroupOwnerLink } from './crypto/group-lane.mjs?v=16';
import { CUTOVER_EPOCH } from './cutover-epoch.mjs?v=7';

export const GROUP_RECORD_SHARD_GENERATION = 18;
function unstampedPastBoundary(stored) {
  return !(Number(stored?.sg) >= GROUP_RECORD_SHARD_GENERATION) && Number.isFinite(CUTOVER_EPOCH) && CUTOVER_EPOCH > 0;
}

export const GROUP_CONTROL_LOG_MAX = 512;
export const GROUP_LEAVES_TO_ACK_MAX = 64;
export const GROUP_CONTROL_LOG_MAX_MEMBERS = 2048;
export const GROUP_PENDING_INVITES_MAX = 256;
export const GROUP_CONTROL_ABANDON_S = 7 * 86_400;
export const GROUP_CONTROL_CONFIRM_S = 600;

export const GROUP_WINDOW_DAYS = 3;
export const GROUP_SIZE_GROUP = 50;

const HEX_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const hexOfBytes = (bytes) => { let out = ''; for (let i = 0; i < bytes.length; i += 1) out += HEX_TABLE[bytes[i]]; return out; };
const hexMade = new WeakMap();
const hex = (bytes) => {
  if (!(bytes instanceof Uint8Array) || bytes.length !== 32) return hexOfBytes(bytes);
  const made = hexMade.get(bytes);
  if (made !== undefined) {
    let same = true;
    for (let i = 0; i < 32; i += 1) if (made.bytes[i] !== bytes[i]) { same = false; break; }
    if (same) return made.text;
  }
  const text = hexOfBytes(bytes);
  hexMade.set(bytes, { bytes: new Uint8Array(bytes), text });
  return text;
};
const unhex = (text) => {
  if (typeof text !== 'string' || text.length % 2 !== 0 || /[^0-9a-f]/i.test(text)) throw new TypeError('bad hex');
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
};
const sameKey = (a, b) => {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
};
const validKeyHex = new Set();
const invalidKeyHex = new Set();
const isValidKeyCached = (key) => {
  if (!(key instanceof Uint8Array) || key.length !== 32) return false;
  const id = hex(key);
  if (validKeyHex.has(id)) return true;
  if (invalidKeyHex.has(id)) return false;
  if (!isValidGroupKey(key)) {
    if (invalidKeyHex.size >= 4096) invalidKeyHex.clear();
    invalidKeyHex.add(id);
    return false;
  }
  if (validKeyHex.size >= 16384) validKeyHex.clear();
  validKeyHex.add(id);
  return true;
};

export function createGroupRecord({ founding, name = null, self, members = [], admins = [], owner = null, openedAt = 0, memberSince = 0 }) {
  if (!(founding?.groupId instanceof Uint8Array) || !(founding?.key instanceof Uint8Array)) {
    throw new TypeError('createGroupRecord needs a founding state from createGroupFounding');
  }
  return {
    groupId: founding.groupId,
    name,
    avatar: null,
    self: self ?? null,
    admins: admins.map((a) => a),
    owner: owner ?? null,
    members: members.map((m) => ({ ...m })),
    epochs: [{ epoch: founding.epoch, generation: founding.generation, key: founding.key }],
    rosterKeys: founding.rosterKey ? { [String(founding.generation)]: founding.rosterKey } : {},
    snapshot: null,
    snapshotApplied: true,
    admitsSinceSnapshot: 0,
    rosterCursor: founding.epoch,
    seqHighWater: {},
    seenSeq: {},
    pendingInvites: [],
    candidates: [],
    leftAt: null,
    openedAt: Number(openedAt) || 0,
    memberSince: Number(memberSince) || 0,
    controlLog: [],
    pendingControl: [],
    rosterSeen: {},
    lastControlFailure: null,
    muted: [],
    hidden: {},
    entryFee: null,
    removals: {},
    accessOwed: [],
  };
}

export const GROUP_ACCESS_OWED_MAX = 256;
const ACCESS_TEXT_MAX = 256;
const accessText = (value) => (typeof value === 'string' && value.length > 0 ? value.slice(0, ACCESS_TEXT_MAX) : null);
const dayOrNull = (value) => (value === null || value === undefined || value === '' || !Number.isSafeInteger(Number(value)) || Number(value) < 0 ? null : Number(value));

export function groupAccessOwedIn(list) {
  const out = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const key = String(entry?.groupKey ?? '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(key) || out.some((held) => held.groupKey === key)) continue;
    out.push({
      groupKey: key, wallet: accessText(entry.wallet), keyId: accessText(entry.keyId), name: accessText(entry.name), at: Number(entry.at) || 0,
      ...(dayOrNull(entry.since) !== null ? { since: dayOrNull(entry.since) } : {}),
      ...(entry.reinvite === true ? { reinvite: true } : {}),
      ...(entry.reinvite === true && dayOrNull(entry.chainAfter) !== null ? { chainAfter: dayOrNull(entry.chainAfter) } : {}),
    });
  }
  return out.slice(-GROUP_ACCESS_OWED_MAX);
}

export function noteGroupAccessOwed(record, members, at = 0) {
  const held = groupAccessOwedIn(record.accessOwed);
  const add = [];
  for (const member of members ?? []) {
    if (!(member?.groupKey instanceof Uint8Array)) continue;
    const key = hex(member.groupKey);
    if (held.some((o) => o.groupKey === key) || add.some((o) => o.groupKey === key)) continue;
    add.push({
      groupKey: key, wallet: member.wallet ?? null, keyId: member.keyId ?? null, name: member.name ?? null, at: Number(at) || 0,
      ...(dayOrNull(member.since) !== null ? { since: dayOrNull(member.since) } : {}),
      ...(member.reinvite === true ? { reinvite: true } : {}),
      ...(member.reinvite === true && dayOrNull(member.chainAfter) !== null ? { chainAfter: dayOrNull(member.chainAfter) } : {}),
    });
  }
  if (add.length === 0) return record;
  return { ...record, accessOwed: groupAccessOwedIn([...held, ...add]) };
}

export function clearGroupAccessOwed(record, groupKey) {
  const key = groupKey instanceof Uint8Array ? hex(groupKey) : String(groupKey ?? '').toLowerCase();
  const held = record.accessOwed ?? [];
  if (!held.some((o) => o.groupKey === key)) return record;
  return { ...record, accessOwed: held.filter((o) => o.groupKey !== key) };
}

export const GROUP_HIDDEN_MAX = 512;
export const GROUP_REMOVALS_MAX = 512;
export const GROUP_MUTED_MAX = 1024;

export function groupMutedIn(list, { owner = null, admins = [], fromOwner = false, held = null } = {}) {
  const out = [];
  const seen = new Set();
  for (const key of Array.isArray(list) ? list : []) {
    if (!isValidKeyCached(key)) continue;
    const id = hex(key);
    if (seen.has(id)) continue;
    if (owner && sameKey(owner, key)) continue;
    if (!fromOwner && admins.some((a) => sameKey(a, key)) && !(Array.isArray(held) && held.some((m) => m instanceof Uint8Array && sameKey(m, key)))) continue;
    seen.add(id);
    out.push(key);
    if (out.length >= GROUP_MUTED_MAX) break;
  }
  return out;
}

export function noteGroupRemoval(removals, groupKeyHex, at, { replace = false } = {}) {
  const when = Math.floor(Number(at) || 0);
  const key = String(groupKeyHex ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key) || when <= 0) return removals ?? {};
  if (!replace && Number(removals?.[key] ?? 0) >= when) return removals ?? {};
  if (Number(removals?.[key] ?? 0) === when) return removals ?? {};
  const next = { ...(removals ?? {}), [key]: when };
  const keys = Object.keys(next);
  if (keys.length > GROUP_REMOVALS_MAX) delete next[keys.sort((a, b) => Number(next[a]) - Number(next[b]))[0]];
  return next;
}

export function mergeGroupRemovals(held, incoming) {
  let next = held ?? {};
  for (const [key, at] of Object.entries(groupRemovalsIn(incoming))) next = noteGroupRemoval(next, key, at);
  return next;
}

export function groupRemovalsForRoster(removals, max = 64) {
  const entries = Object.entries(groupRemovalsIn(removals)).sort((a, b) => Number(b[1]) - Number(a[1]));
  return Object.fromEntries(entries.slice(0, Math.max(0, max)));
}

export function groupRemovedAt(record, groupKey) {
  if (!(groupKey instanceof Uint8Array)) return 0;
  const id = hex(groupKey);
  let at = Number(record?.removals?.[id] ?? 0) || 0;
  for (const said of Object.values(record?.heardRemovals ?? {})) at = Math.max(at, Number(said?.[id] ?? 0) || 0);
  return at;
}

export function groupOwnerWallet(record) {
  const owner = groupOwnerKey(record);
  if (!owner) return null;
  return record?.ownerSeal && record.ownerSeal.o === hex(owner) && typeof record.ownerSeal.w === 'string' ? record.ownerSeal.w : null;
}
export function noteGroupOwnerSeal(record, seal) {
  return record && record.owner instanceof Uint8Array ? takeOwnerSeal(record, seal) : record;
}
function takeOwnerSeal(record, seal) {
  const owner = groupOwnerKey(record);
  if (!(owner instanceof Uint8Array) || !seal || typeof seal.wallet !== 'string' || !(seal.signature instanceof Uint8Array)) return record;
  if (record.self instanceof Uint8Array && sameKey(record.self, owner)) return record;
  const wallet = seal.wallet.trim();
  const sealHex = hex(seal.signature);
  const held = record.ownerSeal?.o === hex(owner) && record.ownerSeal.s === sealHex && record.ownerSeal.w === wallet;
  if (!held && !(record.groupId instanceof Uint8Array && verifyGroupOwnerSeal({ groupId: record.groupId, ownerKey: owner, wallet, signature: seal.signature }))) return record;
  const seatRight = !(record.members ?? []).some((m) => sameKey(m.groupKey, owner) && m.wallet !== wallet);
  if (held && seatRight) return record;
  return {
    ...record,
    ownerSeal: { o: hex(owner), w: wallet, s: sealHex },
    members: (record.members ?? []).map((m) => (sameKey(m.groupKey, owner) && m.wallet !== wallet ? { ...m, wallet } : m)),
  };
}
function ownerSealIn(value) {
  return value && typeof value === 'object' && /^[0-9a-f]{64}$/.test(String(value.o ?? '')) && typeof value.w === 'string' && value.w.trim() && value.w.length <= 128
    && /^[0-9a-f]{128}$/.test(String(value.s ?? '')) ? { o: String(value.o), w: value.w, s: String(value.s) } : null;
}

export function groupMessageKey(row) {
  return `${Number(row.epoch)}.${Number(row.generation ?? 0)}.${hex(row.senderGroupKey ?? new Uint8Array())}.${Number(row.seq ?? 0)}`;
}

export function isGroupMuted(record, groupKey) {
  return Boolean(groupKey) && (record?.muted ?? []).some((m) => sameKey(m, groupKey));
}

export function groupHiddenForRoster(hidden, max = 64) {
  const entries = Object.entries(groupHiddenIn(hidden)).sort((a, b) => Number(b[1].at) - Number(a[1].at));
  return Object.fromEntries(entries.slice(0, Math.max(0, max)));
}

export function currentGroupEpoch(record) {
  let best = null;
  for (const e of record.epochs ?? []) {
    if (!best || e.generation > best.generation || (e.generation === best.generation && e.epoch > best.epoch)) best = e;
  }
  return best;
}

function epochRoot(e) {
  return typeof e?.root === 'string' ? e.root : (e?.key instanceof Uint8Array ? hex(e.key) : '');
}

export function holdsGroupGeneration(record, generation, key) {
  const keyHex = key instanceof Uint8Array ? hex(key) : String(key ?? '').toLowerCase();
  if (!keyHex) return false;
  return (record?.epochs ?? []).some((e) => Number(e.generation) === Number(generation) && epochRoot(e) === keyHex);
}

export async function advanceGroupWindow(record, nowSec, { windowDays = GROUP_WINDOW_DAYS, keepUnread = GROUP_UNREAD_DAYS_KEPT } = {}) {
  const today = groupEpochFromSeconds(nowSec);
  const head = currentGroupEpoch(record);
  if (!head) return record;
  if (today < head.epoch) return record;
  const epochs = [...record.epochs];
  let state = { groupId: record.groupId, ...head };
  let steps = 0;
  const root = epochRoot(head);
  const inherited = {
    ...(Array.isArray(head.stamp) ? { stamp: head.stamp } : {}),
    ...(head.speculative === true ? { speculative: true } : {}),
  };
  while (state.epoch < today && steps < GROUP_MAX_RATCHET_STEPS * 4) {
    state = await advanceGroupEpoch(state);
    epochs.push({ epoch: state.epoch, generation: state.generation, key: state.key, root, ...inherited });
    steps += 1;
  }
  const floor = today - Math.max(0, Number(windowDays));
  let anchor = null;
  if (head.speculative === true) {
    const shown = epochs.filter((e) => e.speculative !== true);
    const top = shown.reduce((most, e) => Math.max(most, Number(e.generation)), -1);
    anchor = shown.filter((e) => Number(e.generation) === top).sort((a, b) => b.epoch - a.epoch)[0] ?? null;
  }
  const kept = epochs.filter((e) => e === anchor || e.epoch >= floor || e.read !== true || e.open === true);
  const firstOf = new Map();
  for (const e of kept) if (!firstOf.has(e.generation) || e.epoch < firstOf.get(e.generation)) firstOf.set(e.generation, e.epoch);
  const superseded = (e) => [...firstOf].some(([generation, first]) => generation > e.generation && e.epoch > first + 1);
  const unreadOld = kept.filter((e) => e.epoch < floor && e !== anchor);
  const drop = Math.max(0, unreadOld.length - Math.max(0, Number(keepUnread)));
  const dropped = new Set([...unreadOld.filter(superseded), ...unreadOld.filter((e) => !superseded(e))].slice(0, drop));
  const result = kept.filter((e) => !dropped.has(e));
  if (steps === 0 && result.length === record.epochs.length) return record;
  return { ...record, epochs: result };
}

export const GROUP_UNREAD_DAYS_KEPT = 30;
export const GROUP_UNREAD_DAYS_PER_PASS = 4;

export function groupEpochsToRead(record, nowSec, { windowDays = GROUP_WINDOW_DAYS, unreadPerPass = GROUP_UNREAD_DAYS_PER_PASS, offset = 0 } = {}) {
  const today = groupEpochFromSeconds(nowSec);
  const floor = today - Math.max(0, Number(windowDays));
  const ceiling = today + 1;
  const inWindow = record.epochs.filter((e) => e.epoch >= floor && e.epoch <= ceiling);
  const missed = record.epochs.filter((e) => e.epoch < floor && (e.read !== true || e.open === true)).sort((a, b) => a.epoch - b.epoch);
  const take = Math.max(0, Number(unreadPerPass));
  const start = missed.length > take ? Math.max(0, Math.floor(Number(offset) || 0)) % missed.length : 0;
  return [...[...missed.slice(start), ...missed.slice(0, start)].slice(0, take), ...inWindow];
}

export function markGroupEpochsRead(record, epochs, nowSec = null) {
  const today = nowSec === null ? null : groupEpochFromSeconds(nowSec);
  const done = new Set((epochs ?? []).map((e) => `${e.epoch}.${e.generation}`));
  const openNow = (e) => today !== null && Number(e.epoch) >= today - 1;
  if (done.size === 0 || !record.epochs.some((e) => done.has(`${e.epoch}.${e.generation}`) && (e.read !== true || (e.open === true && !openNow(e))))) return record;
  return {
    ...record,
    epochs: record.epochs.map((e) => {
      if (!done.has(`${e.epoch}.${e.generation}`)) return e;
      const { open, ...rest } = e;
      return openNow(e) ? { ...rest, read: true, open: true } : { ...rest, read: true };
    }),
  };
}

export function noteGroupSeqFromRows(record, rows) {
  let next = record;
  for (const row of rows ?? []) {
    if (!sameKey(row.senderGroupKey, record.self)) continue;
    const seq = Number(row.seq) + Math.max(1, Number(row.parts ?? 1)) - 1;
    if (!Number.isFinite(seq)) continue;
    next = noteGroupSeq(next, { epoch: row.epoch, generation: row.generation, lane: row.roster ? 'roster' : 'daily', seq });
  }
  return next;
}

export function noteSeenSeqs(record, entries) {
  let next = null;
  for (const [address, seq] of entries ?? []) {
    const key = String(address).toLowerCase();
    const value = Number(seq);
    const held = Number((next ?? record.seenSeq ?? {})[key] ?? -1);
    if (!Number.isFinite(value) || value <= held) continue;
    if (!next) next = { ...(record.seenSeq ?? {}) };
    next[key] = value;
  }
  return next ? { ...record, seenSeq: next } : record;
}

export function pruneSeenSeq(record, keepAddresses) {
  const keep = new Set([...(keepAddresses ?? [])].map((a) => String(a).toLowerCase()));
  const held = record.seenSeq ?? {};
  const next = {};
  for (const [address, seq] of Object.entries(held)) if (keep.has(address)) next[address] = seq;
  return Object.keys(next).length === Object.keys(held).length ? record : { ...record, seenSeq: next };
}

export function noteSeenSeq(record, address, seq) {
  const key = String(address).toLowerCase();
  const held = Number(record.seenSeq?.[key] ?? -1);
  const value = Number(seq);
  if (!Number.isFinite(value) || value <= held) return record;
  return { ...record, seenSeq: { ...(record.seenSeq ?? {}), [key]: value } };
}

export function stampBefore(a, b) {
  if (!Array.isArray(a)) return false;
  if (!Array.isArray(b)) return true;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const x = a[i]; const y = b[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y;
    return String(x) < String(y);
  }
  return false;
}

export const GROUP_CLOSE_GRACE_S = 0;
export const GROUP_LANE_AHEAD_S = 600;
function laneAhead(row) {
  const stamped = Number(row?.createdAt ?? NaN);
  if (!Number.isFinite(stamped)) return false;
  if (stamped >= (Number(row.epoch) + 2) * GROUP_EPOCH_SECONDS - GROUP_LANE_AHEAD_S && stamped < (Number(row.epoch) + 2) * GROUP_EPOCH_SECONDS) return true;
  return Number(row.epoch) === Math.floor(stamped / GROUP_EPOCH_SECONDS) + 1 && Number(row.epoch) * GROUP_EPOCH_SECONDS > stamped + GROUP_LANE_AHEAD_S;
}
function closedLate(record, row) {
  const generation = Number(row.generation ?? 0);
  const closed = record.closedAt?.[String(generation)];
  return Number.isFinite(Number(closed)) && holdsShownLaterThan(record, generation)
    && Number(controlOrder(row)[0]) > Number(closed) + GROUP_CLOSE_GRACE_S;
}
function holdsShownLaterThan(record, generation) {
  return (record.epochs ?? []).some((e) => Number(e.generation) > Number(generation) && e.speculative !== true);
}
function forgetClose(record, generation) {
  const id = String(Number(generation) - 1);
  if (!record.closedAt || !(id in record.closedAt)) return record;
  const { [id]: _gone, ...closedAt } = record.closedAt;
  return { ...record, closedAt };
}
export function foldGroupRowsAgainIfLate(record) {
  const closed = record.closedAt ?? {};
  if (Object.keys(closed).length === 0 && !controlRowsIn(record.controlRows).some((s) => s.late === true)) return record;
  const late = controlRowsIn(record.controlRows).some((s) => s.ok !== false && s.late !== true && holdsShownLaterThan(record, s.generation) && Number.isFinite(Number(closed[String(s.generation)]))
    && Number(s.stamp?.[0] ?? s.createdAt ?? 0) > Number(closed[String(s.generation)]) + GROUP_CLOSE_GRACE_S);
  const isLate = (s) => holdsShownLaterThan(record, s.generation) && Number.isFinite(Number(closed[String(s.generation)])) && Number(s.stamp?.[0] ?? s.createdAt ?? 0) > Number(closed[String(s.generation)]) + GROUP_CLOSE_GRACE_S;
  const stillLate = (s) => isLate(s) || (s.late === true && holdsShownLaterThan(record, s.generation));
  const back = controlRowsIn(record.controlRows).some((s) => s.late === true && !stillLate(s));
  if (!late && !back) return record;
  const dropped = controlRowsIn(record.controlRows).filter((s) => s.late !== true && isLate(s));
  let next = foldGroupRowsOnce({ ...record, controlRows: (record.controlRows ?? []).map((s) => (stillLate(s) ? { ...s, late: true } : (s.late === true ? (({ late, ...rest }) => rest)(s) : s))) }, [], { again: true }).record;
  const selfHex = next.self instanceof Uint8Array ? hex(next.self) : null;
  const base = ownerBaseIn(next.ownerBase);
  for (const s of dropped) {
    if (base && Number(s.kind) === GROUP_KIND.ROSTER && s.sender === base.admin && Number(s.generation) === base.generation && Number(s.epoch) === base.epoch && Number(s.seq) === base.seq) {
      const { ownerBase, ownerBasePrev, ...rest } = next;
      const prev = ownerBaseIn(ownerBasePrev);
      const prevLate = prev && dropped.some((d) => Number(d.kind) === GROUP_KIND.ROSTER && d.sender === prev.admin && Number(d.generation) === prev.generation && Number(d.epoch) === prev.epoch && Number(d.seq) === prev.seq);
      next = prev && !prevLate ? { ...rest, ownerBase: prev } : rest;
    }
    if (!selfHex || s.sender !== selfHex) continue;
    if (Number(s.kind) === GROUP_KIND.ADMIT) {
      const payload = fromStoredValue(s.payload) ?? {};
      const kept = record.controlKeys ?? {};
      const withPair = (m) => {
        if (hasKeyPair(m)) return m;
        const seat = groupMember(record, m.groupKey);
        if (hasKeyPair(seat)) return { ...m, x25519PublicKey: seat.x25519PublicKey, mlKem768PublicKey: seat.mlKem768PublicKey };
        const pair = kept[hex(m.groupKey)];
        return pair ? { ...m, x25519PublicKey: unhexSafe(pair.x), mlKem768PublicKey: unhexSafe(pair.k) } : m;
      };
      const entry = { kind: GROUP_KIND.ADMIT, generation: Number(s.generation), epoch: Number(s.epoch), seq: Number(s.seq), at: Number(s.stamp?.[0] ?? 0), members: (payload.members ?? []).filter((m) => m?.groupKey instanceof Uint8Array).map(withPair).map(memberToLog) };
      next = { ...revertControl(next, entry), lastControlFailure: { kind: GROUP_KIND.ADMIT, at: Number(s.stamp?.[0] ?? 0), refused: true, late: true } };
      if (next.seatedAt) {
        const seatedAt = { ...next.seatedAt };
        for (const m of entry.members ?? []) delete seatedAt[String(m?.groupKey ?? '').toLowerCase()];
        next = { ...next, seatedAt };
      }
    }
  }
  const ownDropped = selfHex ? dropped.filter((s) => s.sender === selfHex && [GROUP_KIND.ADMIN, GROUP_KIND.PROFILE, GROUP_KIND.MUTE, GROUP_KIND.HIDE].includes(Number(s.kind))) : [];
  if (ownDropped.length > 0) {
    const last = ownDropped[ownDropped.length - 1];
    next = { ...next, lastControlFailure: { kind: Number(last.kind), at: Number(last.stamp?.[0] ?? 0), refused: true, late: true } };
  }
  return next;
}
export function adoptGroupGeneration(record, args) {
  const next = adoptGroupGenerationOnce(record, args);
  const { generation, stamp = null, speculative = false, epoch } = args ?? {};
  if (speculative || !Array.isArray(stamp) || !Number.isFinite(Number(stamp[0])) || !(Number(generation) >= 1)) return next;
  const at = Math.max(Number(stamp[0]), Number.isFinite(Number(epoch)) ? Number(epoch) * GROUP_EPOCH_SECONDS : 0);
  if (!holdsGroupGeneration(next, generation, args.key) || Number(next.closedAt?.[String(Number(generation) - 1)]) === at) return next;
  const closed = { ...(next.closedAt ?? {}), [String(Number(generation) - 1)]: at };
  const ids = Object.keys(closed).sort((x, y) => Number(x) - Number(y));
  const keptGenerations = new Set(controlRowsIn(next.controlRows).map((s) => String(Number(s.generation))));
  for (const id of ids.slice(0, Math.max(0, ids.length - 16))) if (!keptGenerations.has(id)) delete closed[id];
  return { ...next, closedAt: closed };
}
function adoptGroupGenerationOnce(record, { epoch, generation, key, stamp = null, speculative = false }) {
  const held = record.epochs.filter((e) => e.generation === generation);
  const keyHex = key instanceof Uint8Array ? hex(key) : '';
  const same = held.find((e) => epochRoot(e) === keyHex);
  if (same) {
    if (same.speculative === true && !speculative) {
      const confirmed = { ...record, epochs: record.epochs.map((e) => (e.generation === generation ? { ...e, speculative: false, stamp: e.stamp ?? stamp ?? null } : e)) };
      const selfHex = record.self instanceof Uint8Array ? hex(record.self) : null;
      const ownerHex = record.owner instanceof Uint8Array ? hex(record.owner) : null;
      const roster = selfHex ? controlRowsIn(confirmed.controlRows).filter((s) => Number(s.kind) === GROUP_KIND.ROSTER && s.ok !== false && s.late !== true
        && Number(s.generation) === Number(generation) && (s.sender === selfHex || (ownerHex !== null && s.sender === ownerHex))
        && !(s.sender === selfHex && record.snapshot?.kc === true && Number(record.snapshot.generation) === Number(s.generation) && Number(record.snapshot.epoch) === Number(s.epoch) && Number(record.snapshot.seq) === Number(s.seq))).pop() : null;
      const senderGroupKey = roster ? unhexSafe(roster.sender) : null;
      return roster && senderGroupKey
        ? { ...confirmed, ...namedOwnerBase(confirmed, { generation: roster.generation, epoch: roster.epoch, seq: roster.seq, parts: roster.parts, senderGroupKey }) }
        : confirmed;
    }
    return record;
  }
  const rival = held[0] ?? null;
  const entry = { epoch, generation, key, stamp: stamp ?? null, ...(speculative ? { speculative: true } : {}) };
  if (!rival) return { ...record, epochs: [...record.epochs, entry] };
  const rivalWins = speculative ? true : (rival.speculative === true ? false : !stampBefore(stamp, rival.stamp));
  if (rivalWins) return record;
  const epochs = record.epochs.filter((e) => e.generation !== generation);
  epochs.push(entry);
  epochs.sort((a, b) => (a.epoch - b.epoch) || (a.generation - b.generation));
  const next = {
    ...record,
    epochs,
    generationLost: [...(record.generationLost ?? []), { generation, key: rival.key }],
  };
  return rival.speculative === true ? dropOwnRowsOfClaim(next, generation) : next;
}

function dropOwnRowsOfClaim(record, generation) {
  const selfHex = record.self instanceof Uint8Array ? hex(record.self) : null;
  if (!selfHex) return record;
  const ofClaim = (s) => s && Number(s.generation) === Number(generation) && s.sender === selfHex;
  const gone = (record.controlRows ?? []).some(ofClaim);
  const base = ownerBaseIn(record.ownerBase);
  const baseGone = Boolean(base && base.generation === Number(generation) && base.admin === selfHex);
  const snapGone = Boolean(record.snapshot && Number(record.snapshot.generation) === Number(generation) && record.snapshot.admin instanceof Uint8Array
    && hex(record.snapshot.admin) === selfHex);
  const pendingGone = (record.pendingControl ?? []).some((e) => Number(e?.kind) === GROUP_KIND.ROSTER && Number(e?.generation) === Number(generation));
  if (!gone && !baseGone && !snapGone && !pendingGone) return record;
  let next = {
    ...record,
    controlRows: (record.controlRows ?? []).filter((s) => !ofClaim(s)),
    pendingControl: (record.pendingControl ?? []).filter((e) => !(Number(e?.kind) === GROUP_KIND.ROSTER && Number(e?.generation) === Number(generation))),
    ...(snapGone ? { snapshot: null, snapshotApplied: true } : {}),
  };
  if (baseGone) { const { ownerBase, ...rest } = next; next = rest; }
  return gone ? foldGroupRowsOnce(next, [], { again: true }).record : next;
}

export function groupMemberPublicKeys(record) {
  const keys = record.members.map((m) => m.groupKey);
  if (record.self && !keys.some((k) => sameKey(k, record.self))) keys.push(record.self);
  return keys;
}

export function groupRosterKeyFor(record, generation) {
  return record.rosterKeys?.[String(generation)] ?? null;
}

export function noteGroupRosterKey(record, generation, rosterKey) {
  if (!(rosterKey instanceof Uint8Array)) throw new TypeError('a roster key must be a Uint8Array');
  return { ...record, rosterKeys: { ...(record.rosterKeys ?? {}), [String(generation)]: rosterKey } };
}

export function groupOwnerKey(record) {
  if (record?.owner) return record.owner;
  const admins = record?.admins ?? [];
  return admins.length === 1 ? admins[0] : null;
}

export function isGroupOwner(record, groupKey) {
  const owner = groupOwnerKey(record);
  return Boolean(owner && groupKey && sameKey(owner, groupKey));
}

function adminSinceIn(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [k, s] of Object.entries(value)) {
    if (/^[0-9a-f]{64}$/.test(k) && Array.isArray(s) && s.length === 4 && Number.isFinite(Number(s[0]))) out[k] = [Number(s[0]), Number(s[1]), String(s[2]), Number(s[3])];
  }
  return Object.keys(out).length > 0 ? out : null;
}
export function isGroupAdmin(record, groupKey) {
  return record.admins.some((a) => sameKey(a, groupKey));
}
function baseWordTaken(record) {
  const writer = Array.isArray(record?.baseAt) ? String(record.baseAt[2] ?? '').toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(writer)) return false;
  if (record.owner instanceof Uint8Array && writer === hex(record.owner)) return true;
  return typeof record.invitedBy === 'string' ? writer === record.invitedBy.toLowerCase() : true;
}
function unreadAbout(row) {
  const k = Number(row.kind);
  if (k === GROUP_KIND.ADMIN || k === GROUP_KIND.ROSTER) return null;
  const keys = new Set([hex(row.senderGroupKey ?? new Uint8Array())]);
  if (k === GROUP_KIND.ADMIT) for (const m of row.payload?.members ?? []) { if (m?.groupKey instanceof Uint8Array) keys.add(hex(m.groupKey)); }
  else if (row.payload?.groupKey instanceof Uint8Array) keys.add(hex(row.payload.groupKey));
  return keys;
}
function entryIsAbout(e, keys) {
  if (keys === null || Number(e.kind) === GROUP_KIND.ADMIN) return true;
  if (keys.has(String(e.sender ?? '').toLowerCase())) return true;
  if ((e.keys ?? []).some((x) => keys.has(String(x).toLowerCase()))) return true;
  return (e.members ?? []).some((m) => keys.has(String(m?.groupKey ?? m ?? '').toLowerCase()));
}
function targetsOfRow(row) {
  const k = Number(row.kind);
  const out = new Set();
  if (k === GROUP_KIND.ADMIT) { for (const m of row.payload?.members ?? []) if (m?.groupKey instanceof Uint8Array) out.add(hex(m.groupKey)); }
  else if (row.payload?.groupKey instanceof Uint8Array) out.add(hex(row.payload.groupKey));
  if (k === GROUP_KIND.HIDE && typeof row.payload?.key === 'string') out.add(`row:${row.payload.key}`);
  if (k === GROUP_KIND.PROFILE) out.add('profile');
  return out;
}
function targetsOfEntry(e) {
  const out = new Set((e.keys ?? []).map((x) => String(x).toLowerCase()));
  for (const m of e.members ?? []) out.add(String(m?.groupKey ?? m ?? '').toLowerCase());
  if (typeof e.key === 'string') out.add(`row:${e.key}`);
  if (Number(e.kind) === GROUP_KIND.PROFILE) out.add('profile');
  return out;
}
function unreadTakenBefore(record, row) {
  const at = controlOrder(row);
  const about = unreadAbout(row);
  const targets = targetsOfRow(row);
  return (record.controlLog ?? []).some((e) => Array.isArray(e?.stamp) && stampBefore(e.stamp, at) && stampBefore(e.stamp, record.baseAt) && e.noop !== true
    && ((entryIsAbout(e, about) && !baseRead(record, { senderGroupKey: unhexSafe(String(e.sender ?? '')) ?? new Uint8Array(), generation: e.generation, epoch: e.epoch, seq: e.seq }))
      || (targets.size > 0 && (e.top === true || !baseRead(record, { senderGroupKey: unhexSafe(String(e.sender ?? '')) ?? new Uint8Array(), generation: e.generation, epoch: e.epoch, seq: e.seq })) && [...targetsOfEntry(e)].some((x) => targets.has(x)))));
}
function sameTargetOfKind(a, b) {
  const k = Number(a.kind);
  if (k !== Number(b.kind)) return false;
  if (k === GROUP_KIND.MUTE) return a.payload?.groupKey instanceof Uint8Array && b.payload?.groupKey instanceof Uint8Array && sameKey(a.payload.groupKey, b.payload.groupKey);
  if (k === GROUP_KIND.HIDE) return typeof a.payload?.key === 'string' && a.payload.key === b.payload?.key;
  if (k === GROUP_KIND.PROFILE) { const fa = ['name', 'avatar', 'entryFee'].filter((f) => f in (a.payload ?? {})); return fa.length > 0 && fa.every((f) => f in (b.payload ?? {})); }
  return false;
}
function departureKeys(row) {
  const k = Number(row.kind);
  if (k === GROUP_KIND.LEAVE) return row.payload?.groupKey instanceof Uint8Array ? [row.payload.groupKey] : [];
  if (k !== GROUP_KIND.REMOVE || row.payload?.envelope) return [];
  const also = (Array.isArray(row.payload?.also) ? row.payload.also : []).map(([key]) => key).filter((key) => key instanceof Uint8Array);
  return row.payload?.groupKey instanceof Uint8Array ? [row.payload.groupKey, ...also] : also;
}
const writerAdminMemo = new WeakMap();
function ownersAdminRows(record, control) {
  let byOwner = writerAdminMemo.get(control);
  if (!byOwner) { byOwner = new Map(); writerAdminMemo.set(control, byOwner); }
  const owner = record.owner instanceof Uint8Array ? record.owner : null;
  const keys = groupRootKeys(record);
  const root = groupRootIn(record?.root);
  const memo = `${owner ? hex(owner) : '-'}|${keys ? keys.map(hex).join(',') : 'legacy'}`;
  if (byOwner.has(memo)) return byOwner.get(memo);
  const admins = control.filter((a) => Number(a.kind) === GROUP_KIND.ADMIN && Array.isArray(a.payload?.admins) && a.senderGroupKey instanceof Uint8Array);
  let rows;
  if (!keys || !root) rows = admins.filter((a) => owner && sameKey(a.senderGroupKey, owner));
  else {
    const linkAt = new Map();
    for (const a of admins) {
      if (typeof a.payload?.link !== 'string') continue;
      const i = root.l.findIndex(([, sig]) => sig === a.payload.link);
      if (i >= 0 && sameKey(keys[i], a.senderGroupKey) && (typeof root.l[i]?.[2] !== 'string' || root.l[i][2] === linkPlaceOf(a)) && !linkAt.has(i)) linkAt.set(i, controlOrder(a));
    }
    rows = admins.filter((a) => {
      const at = controlOrder(a);
      return keys.some((k, i) => sameKey(k, a.senderGroupKey)
        && (i === 0 || (linkAt.has(i - 1) ? !stampBefore(at, linkAt.get(i - 1)) : sameKey(k, keys[keys.length - 1])))
        && (i === keys.length - 1 || (linkAt.has(i) ? !stampBefore(linkAt.get(i), at) : false)));
    });
  }
  const out = rows.map((a) => ({ at: controlOrder(a), admins: a.payload.admins }));
  byOwner.set(memo, out);
  return out;
}
function writerAdminThen(record, r, control) {
  const owner = record.owner instanceof Uint8Array ? record.owner : null;
  if (!owner || sameKey(r.senderGroupKey ?? new Uint8Array(), owner)) return true;
  const at = controlOrder(r);
  let last = null;
  for (const a of ownersAdminRows(record, control)) {
    if (!stampBefore(a.at, at)) continue;
    if (!last || stampBefore(last.at, a.at)) last = a;
  }
  if (!last) return true;
  return last.admins.some((k) => k instanceof Uint8Array && sameKey(k, r.senderGroupKey));
}
const PROFILE_FIELDS = ['name', 'avatar', 'entryFee'];
const laterRowsMemo = new WeakMap();
function laterRowsIndex(record, control) {
  const owner = record.owner instanceof Uint8Array ? hex(record.owner) : '-';
  const keys = groupRootKeys(record);
  const chain = keys ? keys.map(hex).join(',') : 'legacy';
  const baseAt = JSON.stringify(record.baseAt ?? null);
  const held = laterRowsMemo.get(control);
  if (held && held.baseAsOf === record.baseAsOf && held.baseAt === baseAt && held.owner === owner && held.chain === chain) return held.index;
  const index = { mute: new Map(), hide: new Map(), admit: new Map(), profile: new Map() };
  const note = (map, key, at) => { const was = map.get(key); if (!was || stampBefore(was, at)) map.set(key, at); };
  for (const r of control) {
    const k = Number(r.kind);
    if (k !== GROUP_KIND.MUTE && k !== GROUP_KIND.HIDE && k !== GROUP_KIND.PROFILE && k !== GROUP_KIND.ADMIT) continue;
    const at = controlOrder(r);
    if (!stampBefore(at, record.baseAt) || !baseRead(record, r) || !writerAdminThen(record, r, control)) continue;
    if (k === GROUP_KIND.MUTE) { if (r.payload?.groupKey instanceof Uint8Array) note(index.mute, hex(r.payload.groupKey), at); }
    else if (k === GROUP_KIND.HIDE) { if (typeof r.payload?.key === 'string') note(index.hide, r.payload.key, at); }
    else if (k === GROUP_KIND.PROFILE) {
      const fields = PROFILE_FIELDS.filter((f) => f in (r.payload ?? {}));
      for (let m = 1; m < 8; m += 1) {
        const sub = PROFILE_FIELDS.filter((f, i) => (m >> i) & 1);
        if (sub.every((f) => fields.includes(f))) note(index.profile, sub.join(','), at);
      }
    } else for (const m of r.payload?.members ?? []) if (m?.groupKey instanceof Uint8Array) note(index.admit, hex(m.groupKey), at);
  }
  laterRowsMemo.set(control, { baseAsOf: record.baseAsOf, baseAt, owner, chain, index });
  return index;
}
function laterReadOnTarget(record, row, control) {
  const k = Number(row.kind);
  const gone = departureKeys(row);
  if (k !== GROUP_KIND.MUTE && k !== GROUP_KIND.HIDE && k !== GROUP_KIND.PROFILE && gone.length === 0) return false;
  if (!Array.isArray(record.baseAt) || !stampBefore(controlOrder(row), record.baseAt) || !baseWordTaken(record)) return false;
  const at = controlOrder(row);
  const after = (s) => Boolean(s) && stampBefore(at, s);
  if (gone.length > 0) {
    if (record.self instanceof Uint8Array && gone.some((key) => sameKey(key, record.self))) return false;
    const index = laterRowsIndex(record, control);
    return gone.every((key) => after(index.admit.get(hex(key))));
  }
  const index = laterRowsIndex(record, control);
  if (k === GROUP_KIND.MUTE) return row.payload?.groupKey instanceof Uint8Array && after(index.mute.get(hex(row.payload.groupKey)));
  if (k === GROUP_KIND.HIDE) return typeof row.payload?.key === 'string' && after(index.hide.get(row.payload.key));
  const fields = PROFILE_FIELDS.filter((f) => f in (row.payload ?? {}));
  return fields.length > 0 && after(index.profile.get(fields.join(',')));
}
function adminAtRow(record, row) {
  if (!isGroupAdmin(record, row.senderGroupKey)) return false;
  const since = record.adminSince?.[hex(row.senderGroupKey ?? new Uint8Array())];
  return !(Array.isArray(since) && stampBefore(controlOrder(row), since));
}

export function groupMember(record, groupKey) {
  return record.members.find((m) => sameKey(m.groupKey, groupKey)) ?? null;
}

export function notePendingGroupInvite(record, { wallet = null, keyId = null, name = null, at = 0, generation = null, epoch = null, print = null, re = false, dayPrint = null }) {
  const already = (record.pendingInvites ?? []).find((invite) => (wallet && invite.wallet === wallet)
    || (keyId && invite.keyId === keyId));
  if (already) {
    return Number(at) > Number(already.again ?? already.at ?? 0)
      ? { ...record, pendingInvites: record.pendingInvites.map((invite) => (invite === already ? { ...invite, again: Number(at) } : invite)) }
      : record;
  }
  const carried = {
    ...(dayOrNull(generation) !== null ? { generation: dayOrNull(generation) } : {}),
    ...(dayOrNull(epoch) !== null ? { epoch: dayOrNull(epoch) } : {}),
    ...(typeof print === 'string' && /^[0-9a-f]{32}$/.test(print) ? { print } : {}),
    ...(re === true ? { re: true } : {}),
    ...(typeof dayPrint === 'string' && /^[0-9a-f]{32}$/.test(dayPrint) ? { dp: dayPrint } : {}),
  };
  return { ...record, pendingInvites: [...(record.pendingInvites ?? []).slice(-(GROUP_PENDING_INVITES_MAX - 1)), { wallet, keyId, name, at: Number(at), ...carried }] };
}

export function pendingInviteBehind(invite, generation) {
  if (!invite) return null;
  if (dayOrNull(invite.generation) === Number(generation)) return null;
  return dayOrNull(invite.epoch) ?? groupEpochFromSeconds(Number(invite.at ?? 0));
}

export function groupAdminByWallet(record, wallet, same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase()) {
  if (typeof wallet !== 'string' || wallet.length === 0) return null;
  return (record?.members ?? []).find((m) => typeof m.wallet === 'string' && m.wallet.length > 0 && same(m.wallet, wallet)
    && isGroupAdmin(record, m.groupKey)) ?? null;
}

const GROUP_KEY_PRINT_LABEL = new TextEncoder().encode('platho.group.keyprint.v1');
export function groupKeyPrint(groupId, generation, rosterKey) {
  const g = Number(generation);
  if (!(groupId instanceof Uint8Array) || !(rosterKey instanceof Uint8Array) || rosterKey.length !== 32 || !Number.isSafeInteger(g) || g < 0) return null;
  const bytes = new Uint8Array(GROUP_KEY_PRINT_LABEL.length + groupId.length + 4 + rosterKey.length);
  bytes.set(GROUP_KEY_PRINT_LABEL, 0);
  bytes.set(groupId, GROUP_KEY_PRINT_LABEL.length);
  new DataView(bytes.buffer).setUint32(GROUP_KEY_PRINT_LABEL.length + groupId.length, g % 2 ** 32);
  bytes.set(rosterKey, GROUP_KEY_PRINT_LABEL.length + groupId.length + 4);
  return hex(sha256Sync(bytes)).slice(0, 32);
}

const GROUP_DAY_PRINT_LABEL = new TextEncoder().encode('platho.group.dayprint.v1');
export function groupDayPrint(groupId, generation, rosterKey, epoch, dayKey) {
  const g = Number(generation);
  const e = Number(epoch);
  if (!(groupId instanceof Uint8Array) || !(rosterKey instanceof Uint8Array) || rosterKey.length !== 32 || !(dayKey instanceof Uint8Array) || dayKey.length !== 32
    || !Number.isSafeInteger(g) || g < 0 || !Number.isSafeInteger(e) || e < 0) return null;
  const at = GROUP_DAY_PRINT_LABEL.length + groupId.length;
  const bytes = new Uint8Array(at + 8 + 64);
  bytes.set(GROUP_DAY_PRINT_LABEL, 0);
  bytes.set(groupId, GROUP_DAY_PRINT_LABEL.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(at, g % 2 ** 32);
  view.setUint32(at + 4, e % 2 ** 32);
  bytes.set(rosterKey, at + 8);
  bytes.set(dayKey, at + 40);
  return hex(sha256Sync(bytes)).slice(0, 32);
}

export function groupRowDigest(rowKey) {
  return typeof rowKey === 'string' && rowKey.length > 0 ? hex(sha256Sync(new TextEncoder().encode(rowKey))).slice(0, 16) : null;
}

export function groupSeatedInTime(record, keyHex, late = () => false) {
  const id = String(keyHex ?? '').toLowerCase();
  if (!id) return false;
  const names = (list) => (Array.isArray(list) ? list : []).some((m) => String(m?.groupKey?.$h ?? m?.groupKey ?? '').toLowerCase() === id);
  return (record?.controlLog ?? []).some((e) => Number(e.kind) === GROUP_KIND.ADMIT && names(e.members) && !late(Number(e.generation ?? 0), e.stamp));
}

export function catchUpGroupGeneration(record, { generation, epoch, key, rosterKey, snapshot = null, stamp = null }) {
  const head = currentGroupEpoch(record);
  if (head && Number(generation) <= Number(head.generation)) return record;
  if (!(key instanceof Uint8Array) || !(rosterKey instanceof Uint8Array)) throw new TypeError('a generation is taken with its day key and its roster key');
  const pointer = snapshot && Number(snapshot.generation) === Number(generation) ? snapshot : null;
  const next = noteGroupRosterKey(adoptGroupGeneration(record, { epoch: Number(epoch), generation: Number(generation), key, stamp }), Number(generation), rosterKey);
  return {
    ...next,
    snapshot: pointer,
    snapshotApplied: !pointer,
    admitsSinceSnapshot: 0,
    rosterCursor: pointer ? Number(pointer.epoch) : Number(epoch),
  };
}

const invitedAs = (invite, person) => Boolean(person) && ((invite.wallet && invite.wallet === person.wallet) || (invite.keyId && invite.keyId === person.keyId));

export function matchPendingGroupInvite(record, candidate) {
  return (record.pendingInvites ?? []).find((invite) => (invite.wallet && invite.wallet === candidate.wallet)
    || (invite.keyId && invite.keyId === candidate.keyId)) ?? null;
}

export function clearPendingGroupInvite(record, invite) {
  return { ...record, pendingInvites: (record.pendingInvites ?? []).filter((held) => held !== invite) };
}

export const GROUP_MAX_CANDIDATES = 512;

export function noteGroupCandidate(record, candidate, { at = 0 } = {}) {
  if (!(candidate?.groupKey instanceof Uint8Array)) throw new TypeError('a candidate needs a groupKey');
  if (groupMember(record, candidate.groupKey) && !record.leaving?.[hex(candidate.groupKey)]) return record;
  if ((record.candidates ?? []).some((held) => sameKey(held.groupKey, candidate.groupKey))) return record;
  const held = (record.candidates ?? []).slice();
  while (held.length > GROUP_MAX_CANDIDATES - 1) {
    const waiting = held.findIndex((c) => c.declined !== true);
    held.splice(waiting === -1 ? 0 : waiting, 1);
  }
  return {
    ...record,
    candidates: [...held, {
      groupKey: candidate.groupKey,
      wallet: candidate.wallet ?? null,
      keyId: candidate.keyId ?? null,
      name: candidate.name ?? null,
      x25519PublicKey: candidate.x25519PublicKey ?? null,
      mlKem768PublicKey: candidate.mlKem768PublicKey ?? null,
      at: Number(at),
      ...(Number(candidate.tokenAt ?? 0) > 0 ? { tokenAt: Number(candidate.tokenAt) } : {}),
      paid: candidate.paid === true ? true : candidate.paid === false ? false : null,
      ...(candidate.signed === true ? { signed: true } : {}),
      ...(Number.isSafeInteger(candidate.heldGeneration) && candidate.heldGeneration >= 0 ? { heldGeneration: candidate.heldGeneration } : {}),
      ...(typeof candidate.heldKey === 'string' && /^[0-9a-f]{32}$/.test(candidate.heldKey) && Number.isSafeInteger(candidate.heldEpoch) ? { heldKey: candidate.heldKey, heldEpoch: candidate.heldEpoch } : {}),
      ...(Array.isArray(candidate.unjudged) && candidate.unjudged.length > 0 ? { unjudged: candidate.unjudged.filter((d) => /^[0-9a-f]{16}$/.test(String(d))).slice(0, 8) } : {}),
    }],
  };
}

export function noteGroupCandidatePaid(record, groupKey, paid) {
  const value = paid === true ? true : paid === false ? false : null;
  const held = (record.candidates ?? []).find((c) => sameKey(c.groupKey, groupKey));
  if (!held || held.paid === value) return record;
  return { ...record, candidates: record.candidates.map((c) => (c === held ? { ...c, paid: value } : c)) };
}

export function noteGroupCandidateAsked(record, groupKey, tokenAt) {
  const at = Number(tokenAt) || 0;
  const held = (record.candidates ?? []).find((c) => sameKey(c.groupKey, groupKey));
  if (!held || !(at > groupCandidateAskedAt(held))) return record;
  return { ...record, candidates: record.candidates.map((c) => (c === held ? { ...c, againAt: at } : c)) };
}

export function noteGroupCandidateHeld(record, groupKey, { heldGeneration = null, heldKey = null, heldEpoch = null, unjudged = null } = {}) {
  const held = (record.candidates ?? []).find((c) => sameKey(c.groupKey, groupKey));
  if (!held) return record;
  const generation = Number.isSafeInteger(heldGeneration) && heldGeneration >= 0 ? heldGeneration : null;
  const day = Number.isSafeInteger(heldEpoch) && heldEpoch >= 0 ? heldEpoch : null;
  const print = typeof heldKey === 'string' && /^[0-9a-f]{32}$/.test(heldKey) && day !== null ? heldKey : null;
  const waiting = Array.isArray(unjudged) ? unjudged.filter((d) => /^[0-9a-f]{16}$/.test(String(d))).slice(0, 8) : [];
  if ((held.heldGeneration ?? null) === generation && (held.heldKey ?? null) === print && (held.heldEpoch ?? null) === (print !== null ? day : null)
    && (held.unjudged ?? []).join(',') === waiting.join(',')) return record;
  const { heldGeneration: _generation, heldKey: _print, heldEpoch: _day, unjudged: _waiting, ...rest } = held;
  const next = { ...rest, ...(generation !== null ? { heldGeneration: generation } : {}), ...(print !== null ? { heldKey: print, heldEpoch: day } : {}), ...(waiting.length > 0 ? { unjudged: waiting } : {}) };
  return { ...record, candidates: record.candidates.map((c) => (c === held ? next : c)) };
}

export function groupCandidateAskedAt(candidate) {
  return Math.max(groupCandidateAnsweredFor(candidate), Number(candidate?.againAt ?? 0));
}
export function groupCandidateAnsweredFor(candidate) {
  return Number(candidate?.tokenAt ?? 0) || Number(candidate?.at ?? 0);
}
function answeredAt(candidate, at) {
  const asked = groupCandidateAskedAt(candidate);
  const stamp = Number(at);
  return !(asked > 0) || !Number.isFinite(stamp) || asked <= stamp;
}

export function serializeGroupCandidate(c) {
  return {
    groupKey: hex(c.groupKey), wallet: c.wallet ?? null, keyId: c.keyId ?? null, name: c.name ?? null,
    x: c.x25519PublicKey ? hex(c.x25519PublicKey) : null, k: c.mlKem768PublicKey ? hex(c.mlKem768PublicKey) : null,
    at: Number(c.at ?? 0),
    ...(Number(c.tokenAt ?? 0) > 0 ? { ta: Number(c.tokenAt) } : {}),
    ...(Number(c.againAt ?? 0) > 0 ? { ag: Number(c.againAt) } : {}),
    ...(c.paid === true || c.paid === false ? { p: c.paid } : {}),
    ...(c.declined === true ? { d: 1 } : {}),
    ...(c.signed === true ? { sg: 1 } : {}),
    ...(Number.isSafeInteger(c.heldGeneration) && c.heldGeneration >= 0 ? { hg: c.heldGeneration } : {}),
    ...(typeof c.heldKey === 'string' && /^[0-9a-f]{32}$/.test(c.heldKey) && Number.isSafeInteger(c.heldEpoch) ? { hk: c.heldKey, he: c.heldEpoch } : {}),
    ...(Array.isArray(c.unjudged) && c.unjudged.length > 0 ? { uj: c.unjudged.slice(0, 8) } : {}),
  };
}

export function parseGroupCandidate(c) {
  return {
    groupKey: unhex(c.groupKey), wallet: c.wallet ?? null, keyId: c.keyId ?? null, name: c.name ?? null,
    x25519PublicKey: c.x ? unhex(c.x) : null, mlKem768PublicKey: c.k ? unhex(c.k) : null, at: Number(c.at ?? 0),
    paid: c.p === true ? true : c.p === false ? false : null,
    ...(Number(c.ta ?? 0) > 0 ? { tokenAt: Number(c.ta) } : {}),
    ...(Number(c.ag ?? 0) > 0 ? { againAt: Number(c.ag) } : {}),
    ...(c.d === 1 ? { declined: true } : {}),
    ...(c.sg === 1 ? { signed: true } : {}),
    ...(Number.isSafeInteger(c.hg) && c.hg >= 0 ? { heldGeneration: c.hg } : {}),
    ...(typeof c.hk === 'string' && /^[0-9a-f]{32}$/.test(c.hk) && Number.isSafeInteger(c.he) && c.he >= 0 ? { heldKey: c.hk, heldEpoch: c.he } : {}),
    ...(Array.isArray(c.uj) ? { unjudged: c.uj.filter((d) => typeof d === 'string' && /^[0-9a-f]{16}$/.test(d)).slice(0, 8) } : {}),
  };
}

export function declineGroupCandidate(record, groupKey) {
  const held = (record.candidates ?? []).find((c) => sameKey(c.groupKey, groupKey));
  if (!held || held.declined === true) return record;
  const { againAt: _again, ...asItStands } = held;
  const asked = groupCandidateAskedAt(held);
  const moved = Number(held.againAt ?? 0) > 0;
  return { ...record, candidates: record.candidates.map((c) => (c === held ? { ...asItStands, ...(asked > 0 ? { tokenAt: asked } : {}), ...(moved ? { paid: null } : {}), declined: true } : c)) };
}

export function groupCandidatesWaiting(record) {
  return (record?.candidates ?? []).filter((c) => c.declined !== true);
}

function seqKey({ epoch, generation, lane = 'daily' }) {
  return lane === 'roster' ? `r.${epoch}.${generation}` : `${epoch}.${generation}`;
}

export function nextGroupSeq(record, state) {
  return Number(record.seqHighWater[seqKey(state)] ?? 0) + 1;
}

export function noteGroupSeq(record, state) {
  const key = seqKey(state);
  const held = Number(record.seqHighWater[key] ?? 0);
  if (Number(state.seq) <= held) return record;
  return { ...record, seqHighWater: { ...record.seqHighWater, [key]: Number(state.seq) } };
}

export function controlOrder(row) {
  let stamped = Number(row.createdAt ?? NaN);
  const claimed = Number(row.payload?.sentAt ?? NaN);
  if (Number.isFinite(stamped) && Number.isFinite(Number(row.epoch))) {
    const ahead = Number(row.epoch) - Math.floor(stamped / GROUP_EPOCH_SECONDS);
    if (ahead >= 1 && ahead <= 2) stamped = Math.max(stamped, Number(row.epoch) * GROUP_EPOCH_SECONDS);
  }
  return [Number.isFinite(stamped) ? stamped : claimed, Number.isFinite(stamped) ? 0 : 1, hex(row.senderGroupKey ?? new Uint8Array()), Number(row.seq ?? 0)];
}

function beforeOther(a, b) {
  const [at, ap, ak, as] = controlOrder(a);
  const [bt, bp, bk, bs] = controlOrder(b);
  if (at !== bt) return at < bt;
  if (ap !== bp) return ap < bp;
  if (ak !== bk) return ak < bk;
  const ag = Number(a.generation ?? 0);
  const bg = Number(b.generation ?? 0);
  if (ag !== bg) return ag < bg;
  return as < bs;
}

function logEntryOf(row, effect) {
  return {
    kind: row.kind, sender: hex(row.senderGroupKey ?? new Uint8Array()), epoch: Number(row.epoch), seq: Number(row.seq ?? 0),
    generation: Number(row.generation ?? 0), stamp: controlOrder(row), ...effect,
  };
}

function appendControlLog(record, entry) {
  const held = record.controlLog ?? [];
  if (held.some((e) => e.sender === entry.sender && e.epoch === entry.epoch && e.seq === entry.seq && e.kind === entry.kind && Number(e.generation ?? 0) === Number(entry.generation ?? 0))) return record;
  const log = [...held, entry].sort((a, b) => (stampBefore(a.stamp, b.stamp) ? -1 : 1));
  const kept = trimControlLog(log);
  if (kept.length === log.length) return { ...record, controlLog: kept };
  const cut = log[log.length - kept.length - 1]?.stamp;
  const was = Array.isArray(record.logCut) ? record.logCut : null;
  return { ...record, controlLog: kept, logCut: Array.isArray(cut) && (!was || stampBefore(was, cut)) ? cut : was };
}

function trimControlLog(log) {
  let start = Math.max(0, log.length - GROUP_CONTROL_LOG_MAX);
  let members = 0;
  for (let i = log.length - 1; i >= start; i -= 1) {
    members += Array.isArray(log[i]?.members) ? log[i].members.length : 0;
    if (members > GROUP_CONTROL_LOG_MAX_MEMBERS) { start = i + 1; break; }
  }
  return start === 0 ? log : log.slice(start);
}

function coveredByAsOf(asOf, entry) {
  if (entry.kind === GROUP_KIND.LEAVE) return false;
  const at = asOf?.[entry.sender];
  if (!at) return false;
  if (at.g !== undefined && at.g !== null && entry.generation !== undefined && Number(entry.generation) !== Number(at.g)) {
    return Number(entry.generation) < Number(at.g);
  }
  return entry.epoch < Number(at.epoch) || (entry.epoch === Number(at.epoch) && entry.seq <= Number(at.seq));
}

function rosterIsOwnersWord(next, row, fromOwner) {
  if (!fromOwner) return false;
  const named = row.payload?.owner && isValidKeyCached(row.payload.owner) ? row.payload.owner : null;
  if (next.owner instanceof Uint8Array && !(named && sameKey(named, row.senderGroupKey))) return false;
  const asOf = row.payload?.asOf;
  const base = next.base && typeof next.base === 'object' ? next.base : null;
  const log = [...(base?.controlLog ?? []), ...(next.controlLog ?? [])];
  let adminsReadAt = null;
  for (const e of log) {
    if (Number(e?.kind) !== GROUP_KIND.ADMIN) continue;
    if (!coveredByAsOf(asOf, e)) return false;
    if (!adminsReadAt || stampBefore(adminsReadAt, e.stamp)) adminsReadAt = e.stamp;
  }
  const namesAdmin = new Set((row.payload?.admins ?? []).filter((a) => isValidKeyCached(a)).map((a) => hex(a)));
  for (const e of log) {
    if (!(Number(e?.kind) === GROUP_KIND.LEAVE || Number(e?.kind) === GROUP_KIND.REMOVE) || coveredByAsOf(asOf, e)) continue;
    if (adminsReadAt && stampBefore(e.stamp, adminsReadAt)) continue;
    if ((e.keys ?? []).some((k) => namesAdmin.has(String(k).toLowerCase()))) return false;
  }
  const baseBy = Array.isArray(next.baseAt) ? String(next.baseAt[2] ?? '').toLowerCase() : '';
  const behind = Boolean(next.baseAsOf) && Array.isArray(next.baseAt) && next.owner instanceof Uint8Array
    && (baseBy === hex(next.owner) || (next.self instanceof Uint8Array && (baseBy === hex(next.self) || sameKey(next.self, next.owner))))
    && Object.entries(next.baseAsOf).some(([lane, at]) => {
      const mine = asOf?.[lane];
      if (!mine) return true;
      const g = Number(mine.g ?? 0); const ag = Number(at.g ?? 0);
      if (g !== ag) return g < ag;
      return Number(mine.epoch) < Number(at.epoch) || (Number(mine.epoch) === Number(at.epoch) && Number(mine.seq) < Number(at.seq));
    });
  return !behind;
}

export function groupRosterAsOf(record) {
  const out = { ...(record?.rosterSeen ?? {}) };
  const later = (a, b) => { const ag = Number(a?.g ?? 0); const bg = Number(b?.g ?? 0); return ag !== bg ? ag > bg : (Number(a.epoch) !== Number(b.epoch) ? Number(a.epoch) > Number(b.epoch) : Number(a.seq) > Number(b.seq)); };
  const baseBy = Array.isArray(record?.baseAt) ? String(record.baseAt[2] ?? '').toLowerCase() : '';
  const trusted = baseBy && ((record.owner instanceof Uint8Array && baseBy === hex(record.owner)) || (record.self instanceof Uint8Array && baseBy === hex(record.self)));
  if (trusted) for (const [lane, at] of Object.entries(record.baseAsOf ?? {})) if (!out[lane] || later(at, out[lane])) out[lane] = { epoch: Number(at.epoch), seq: Number(at.seq), g: Number(at.g ?? 0) };
  return out;
}

function replayEntry(next, entry, seated = null) {
  if (entry.noop === true) return next;
  switch (entry.kind) {
    case GROUP_KIND.ADMIT: {
      const seatedSet = seated ?? new Set(next.members.map((m) => hex(m.groupKey)));
      const goneLog = latestGoneStamps(next.controlLog ?? []);
      const byOwner = !(next.owner instanceof Uint8Array) || entry.sender === hex(next.owner);
      const added = [];
      for (const logged of entry.members ?? []) {
        const id = String(logged?.groupKey ?? '').toLowerCase();
        if (seatedSet.has(id)) continue;
        const gone = goneLog.get(id);
        if ((gone && stampBefore(entry.stamp, gone)) || Number(next.goneAt?.[id] ?? 0) > Number(entry.stamp?.[0] ?? 0)) continue;
        const m = memberFromLog(logged);
        if (!m) continue;
        if (!byOwner && !pinAllows(next, m)) continue;
        if (next.members.length + added.length >= GROUP_MEMBERS_MAX) break;
        seatedSet.add(hex(m.groupKey));
        added.push(m);
      }
      return added.length === 0 ? next : noteSeated({ ...next, members: [...next.members, ...added] }, added.map((m) => m.groupKey), Number(entry.stamp?.[0] ?? 0));
    }
    case GROUP_KIND.REMOVE:
    case GROUP_KIND.LEAVE: {
      const gone = (entry.keys ?? []).map(unhexSafe).filter(Boolean);
      const unseated = new Set(gone.filter((key) => (seated ? seated.has(hex(key)) : Boolean(groupMember(next, key)))).map((key) => hex(key)));
      if (seated) for (const key of gone) seated.delete(hex(key));
      let removals = next.removals ?? {};
      if (entry.kind === GROUP_KIND.REMOVE && entry.writeDown !== true) {
        for (const key of gone) if (unseated.has(hex(key))) removals = noteGroupRemoval(removals, hex(key), Number(entry.stamp?.[0] ?? 0));
      }
      return {
        ...next,
        members: next.members.filter((m) => !gone.some((k) => sameKey(k, m.groupKey))),
        admins: next.admins.filter((a) => !gone.some((k) => sameKey(k, a))),
        muted: (next.muted ?? []).filter((m) => !gone.some((k) => sameKey(k, m))),
        removals,
      };
    }
    case GROUP_KIND.ADMIN: {
      const admins = (entry.admins ?? []).map(unhexSafe).filter(Boolean);
      if (admins.length === 0) return next;
      const owner = entry.owner ? unhexSafe(entry.owner) : null;
      return { ...next, admins, ...(owner ? { owner } : {}) };
    }
    case GROUP_KIND.PROFILE:
      return entry.profile && typeof entry.profile === 'object' ? { ...next, ...entry.profile } : next;
    case GROUP_KIND.MUTE: {
      const keys = (entry.keys ?? []).map(unhexSafe).filter(Boolean);
      if (keys.length === 0) return next;
      const muted = entry.lift
        ? (next.muted ?? []).filter((m) => !keys.some((k) => sameKey(k, m)))
        : [...(next.muted ?? []), ...keys.filter((k) => !isGroupMuted(next, k))];
      return { ...next, muted };
    }
    case GROUP_KIND.HIDE: {
      if (!isGroupRowKey(entry.key)) return next;
      const hidden = { ...(next.hidden ?? {}) };
      if (entry.lift) delete hidden[entry.key]; else if (!(entry.key in hidden)) hidden[entry.key] = { at: Number(entry.hiddenAt ?? 0) || 0, excerpt: entry.excerpt ?? '' };
      return { ...next, hidden };
    }
    default:
      return next;
  }
}

const unhexSafe = (text) => { try { return unhex(text); } catch { return null; } };
const memberToLog = (m) => ({
  groupKey: hex(m.groupKey), wallet: m.wallet ?? null, keyId: m.keyId ?? null, name: m.name ?? null,
  x: m.x25519PublicKey ? hex(m.x25519PublicKey) : null, k: m.mlKem768PublicKey ? hex(m.mlKem768PublicKey) : null,
});
const memberFromLog = (m) => {
  const groupKey = unhexSafe(m?.groupKey);
  if (!groupKey) return null;
  return {
    groupKey, wallet: m.wallet ?? null, keyId: m.keyId ?? null, name: m.name ?? null,
    x25519PublicKey: m.x ? unhexSafe(m.x) : null, mlKem768PublicKey: m.k ? unhexSafe(m.k) : null,
  };
};

function noteSeatSeen(record, row, { seated = false } = {}) {
  if (!(record?.self instanceof Uint8Array) || !row?.payload?.asOf || typeof row.payload.asOf !== 'object') return record;
  if (!(row.payload.members ?? []).some((m) => m?.groupKey instanceof Uint8Array && sameKey(m.groupKey, record.self))) return record;
  const writer = hex(row.senderGroupKey ?? new Uint8Array());
  const trusted = (typeof record.invitedBy === 'string' && writer === record.invitedBy.toLowerCase())
    || (record.owner instanceof Uint8Array && writer === hex(record.owner))
    || (typeof record.invitedBy !== 'string' && Number(row.kind) === GROUP_KIND.ADMIT && seated);
  if (!trusted) return record;
  const g = Number(row.generation ?? 0);
  if (record.seatSeen && Number(record.seatSeen.g) > g) return record;
  const lanes = { ...(record.seatSeen && Number(record.seatSeen.g) === g ? record.seatSeen.lanes ?? {} : {}) };
  let changed = !(record.seatSeen && Number(record.seatSeen.g) === g);
  for (const [lane, at] of Object.entries(row.payload.asOf).slice(0, 64)) {
    const prefix = String(lane).toLowerCase().slice(0, 16);
    const place = { g: Number(at?.g ?? 0), epoch: Number(at?.epoch), seq: Number(at?.seq) };
    if (!/^[0-9a-f]{16}$/.test(prefix) || ![place.g, place.epoch, place.seq].every(Number.isSafeInteger)) continue;
    const held = lanes[prefix];
    if (held && (held.g > place.g || (held.g === place.g && (held.epoch > place.epoch || (held.epoch === place.epoch && held.seq >= place.seq))))) continue;
    lanes[prefix] = place;
    changed = true;
  }
  return changed ? { ...record, seatSeen: { g, lanes } } : record;
}
function noteOwnLeaveChainAt(record, row) {
  if (!(record?.self instanceof Uint8Array) || !record.leaveSent || !sameKey(row.payload?.groupKey, record.self)) return record;
  if (!(Number(record.leftAt) > 0) || Number(row.payload?.sentAt) !== Number(record.leftAt)) return record;
  const at = Number(row.createdAt);
  if (!Number.isSafeInteger(at) || at <= 0) return record;
  const held = Number(record.leaveSent.chainAt ?? 0);
  if (held > 0 && held <= at) return record;
  return { ...record, leaveSent: { ...record.leaveSent, chainAt: at } };
}
function noteAskAnswered(record, row, at) {
  if (!(record?.self instanceof Uint8Array) || !Array.isArray(row?.payload?.asked)) return record;
  const index = (row.payload.members ?? []).findIndex((m) => m?.groupKey instanceof Uint8Array && sameKey(m.groupKey, record.self));
  const asked = index >= 0 ? Number(row.payload.asked[index]) : 0;
  if (!(Number.isSafeInteger(asked) && asked > 0 && asked <= Number(at)) || asked <= Number(record.admittedAsk ?? 0)) return record;
  return { ...record, admittedAsk: asked };
}
function seatSeenIn(value) {
  if (!value || typeof value !== 'object' || !Number.isSafeInteger(Number(value.g)) || !value.lanes || typeof value.lanes !== 'object') return null;
  const lanes = {};
  for (const [lane, at] of Object.entries(value.lanes).slice(0, 64)) {
    const place = { g: Number(at?.g ?? 0), epoch: Number(at?.epoch), seq: Number(at?.seq) };
    if (/^[0-9a-f]{16}$/.test(lane) && [place.g, place.epoch, place.seq].every(Number.isSafeInteger)) lanes[lane] = place;
  }
  return { g: Number(value.g), lanes };
}

export function noteRosterSeen(record, rows) {
  let seen = record.rosterSeen ?? {};
  let changed = false;
  for (const row of rows ?? []) {
    if (!row?.roster || !(row.senderGroupKey instanceof Uint8Array)) continue;
    const admin = hex(row.senderGroupKey);
    const epoch = Number(row.epoch); const seq = Number(row.seq ?? 0); const g = Number(row.generation ?? 0);
    const held = seen[admin];
    const heldG = Number(held?.g ?? 0);
    if (held && (heldG > g || (heldG === g && (held.epoch > epoch || (held.epoch === epoch && held.seq >= seq))))) continue;
    if (!changed) { seen = { ...seen }; changed = true; }
    seen[admin] = { epoch, seq, g };
  }
  return changed ? { ...record, rosterSeen: seen } : record;
}

const admitIndexCache = new WeakMap();
export function groupAdmittedAt(record, key, { seated = null } = {}) {
  const id = hex(key);
  const kept = Number(record?.seatedAt?.[id] ?? 0);
  const sits = typeof seated === 'boolean' ? seated : Boolean(groupMember(record, key));
  const stamp = sits ? latestAdmitStamps(record?.controlLog ?? []).get(id) : null;
  const logged = Array.isArray(stamp) ? Number(stamp[0]) : 0;
  const at = Math.max(kept, logged);
  return at > 0 ? at : null;
}
const GROUP_SEATED_AT_KEPT = 16_384;
export const GROUP_SEATED_AT_KEPT_S = 8 * 86_400;
function noteSeated(record, keys, at) {
  if (!Array.isArray(keys) || keys.length === 0 || !(Number(at) > 0)) return record;
  const kept = record.seatedAt ?? {};
  if (keys.every((key) => Number(kept[key instanceof Uint8Array ? hex(key) : String(key).toLowerCase()] ?? 0) >= Number(at))) return record;
  const from = Number(at) - GROUP_SEATED_AT_KEPT_S;
  const moving = new Set(keys.map((key) => (key instanceof Uint8Array ? hex(key) : String(key).toLowerCase())));
  const held = {};
  let count = 0;
  for (const id in kept) {
    if (moving.has(id) || !(Number(kept[id]) >= from)) continue;
    held[id] = kept[id];
    count += 1;
  }
  for (const id of moving) {
    held[id] = Math.max(Number(at), Number(kept[id] ?? 0));
    count += 1;
  }
  if (count > GROUP_SEATED_AT_KEPT) {
    let drop = count - GROUP_SEATED_AT_KEPT;
    for (const id in held) { if (drop <= 0) break; delete held[id]; drop -= 1; }
  }
  return { ...record, seatedAt: held };
}
function seatedAtIn(value) {
  if (!value || typeof value !== 'object') return null;
  const kept = Object.entries(value).filter(([k, at]) => HEX_ID.test(String(k)) && Number(at) > 0).slice(-GROUP_SEATED_AT_KEPT);
  return kept.length > 0 ? Object.fromEntries(kept.map(([k, at]) => [String(k).toLowerCase(), Number(at)])) : null;
}
function latestAdmitStamps(log) {
  let index = admitIndexCache.get(log);
  if (index) return index;
  index = new Map();
  for (const e of log) {
    if (e?.kind !== GROUP_KIND.ADMIT) continue;
    for (const m of e.members ?? []) {
      const key = String(m?.groupKey ?? '').toLowerCase();
      const held = index.get(key);
      if (!held || stampBefore(held, e.stamp)) index.set(key, e.stamp);
    }
  }
  admitIndexCache.set(log, index);
  return index;
}

function previousRosterIn(value) {
  if (!value || typeof value !== 'object') return null;
  const generation = Number(value.generation); const from = Number(value.from); const to = Number(value.to);
  return [generation, from, to].every(Number.isSafeInteger) && generation >= 0 && from >= 0 && to >= from ? { generation, from, to } : null;
}

const goneIndexCache = new WeakMap();
function latestGoneStamps(log) {
  let index = goneIndexCache.get(log);
  if (index) return index;
  index = new Map();
  for (const e of log) {
    if (e?.kind !== GROUP_KIND.REMOVE && e?.kind !== GROUP_KIND.LEAVE) continue;
    for (const k of e.keys ?? []) {
      const key = String(k ?? '').toLowerCase();
      const held = index.get(key);
      if (!held || stampBefore(held, e.stamp)) index.set(key, e.stamp);
    }
  }
  goneIndexCache.set(log, index);
  return index;
}

function readmittedAfter(record, keyHex, stamp) {
  const log = record.controlLog;
  if (!Array.isArray(log) || log.length === 0) return false;
  const latest = latestAdmitStamps(log).get(String(keyHex).toLowerCase());
  return Boolean(latest) && stampBefore(stamp, latest);
}

function departedAfter(record, keyHex, stamp) {
  const id = String(keyHex).toLowerCase();
  const gone = latestGoneStamps(record.controlLog ?? []).get(id);
  return (Boolean(gone) && stampBefore(stamp, gone)) || Number(record.goneAt?.[id] ?? 0) > Number(stamp?.[0] ?? 0);
}

function beforeThisMembership(record, row) {
  const at = Number(controlOrder(row)[0]);
  const since = Number(record.memberSince ?? 0) || Number(record.openedAt ?? 0);
  return since > 0 && Number.isFinite(at) && at < since;
}

const hasKeyPair = (m) => m?.x25519PublicKey instanceof Uint8Array && m.x25519PublicKey.length === 32
  && m?.mlKem768PublicKey instanceof Uint8Array && m.mlKem768PublicKey.length === 1184;
const pairPin = (m) => {
  if (!hasKeyPair(m)) return null;
  const both = new Uint8Array(32 + m.mlKem768PublicKey.length);
  both.set(m.x25519PublicKey, 0);
  both.set(m.mlKem768PublicKey, 32);
  return hex(sha256Sync(both)).slice(0, 32);
};
const PIN = /^[0-9a-f]{32}$/;
export const isGroupPairPin = (pin) => PIN.test(String(pin ?? ''));
const memberPin = (m) => (typeof m?.p === 'string' && PIN.test(m.p) ? m.p : pairPin(m));
function ownReads(record, generation) {
  const reads = ownCoverage(record, generation);
  return Object.keys(reads).length <= AGREED_READS_MAX ? reads : null;
}
function readsIn(value, generation) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const [lane, at] of Object.entries(value).slice(0, AGREED_READS_MAX)) {
    const key = String(lane).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(key)) continue;
    if (at === 0 || at === null) { out[key] = null; continue; }
    const epoch = Number(Array.isArray(at) ? at[0] : at?.epoch); const seq = Number(Array.isArray(at) ? at[1] : at?.seq);
    if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq)) continue;
    out[key] = { epoch, seq, g: Number(generation) };
  }
  return out;
}
function readsAsBase(reads) {
  return baseAsOfIn(Object.fromEntries(Object.entries(reads ?? {}).filter(([, at]) => at && typeof at === 'object')));
}
function ownCoverage(record, generation) {
  const out = {};
  const g = Number(generation);
  const take = (lane, at) => {
    const key = String(lane).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(key) || !at || typeof at !== 'object' || Number(at.g ?? 0) !== g) return;
    const epoch = Number(at.epoch); const seq = Number(at.seq);
    if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq)) return;
    const held = out[key];
    if (!held || held.epoch < epoch || (held.epoch === epoch && held.seq < seq)) out[key] = { epoch, seq, g };
  };
  for (const [lane, at] of Object.entries(record.rosterSeen ?? {})) take(lane, at);
  for (const [lane, at] of Object.entries(record.baseAsOf ?? {})) take(lane, at);
  return out;
}
function rosterAgrees(record, payload) {
  const members = Array.isArray(payload?.members) ? payload.members : [];
  if (members.length !== (record.members ?? []).length) return false;
  if (new Set(members.map((m) => (m?.groupKey instanceof Uint8Array ? hex(m.groupKey) : ''))).size !== members.length) return false;
  const seated = new Map((record.members ?? []).map((m) => [hex(m.groupKey), m]));
  for (const m of members) {
    const held = m?.groupKey instanceof Uint8Array ? seated.get(hex(m.groupKey)) : null;
    if (!held) return false;
    const pin = memberPin(m);
    if (!pin || pin !== memberPin(held)) return false;
    if (String(m.wallet ?? '') !== String(held.wallet ?? '') || String(m.name ?? '') !== String(held.name ?? '')) return false;
  }
  const hiddenKeys = (h) => Object.keys(h && typeof h === 'object' ? h : {}).sort().join(',');
  if (hiddenKeys(payload.hidden) !== hiddenKeys(groupHiddenForRoster(record.hidden))) return false;
  for (const [id, pin] of Object.entries(payload.pins && typeof payload.pins === 'object' ? payload.pins : {})) {
    if ((record.formerPairs ?? {})[String(id)]?.pin !== String(pin)) return false;
  }
  const keys = (list) => (Array.isArray(list) ? list : []).filter((k) => k instanceof Uint8Array).map(hex).sort().join(',');
  return keys(payload.admins) === keys(record.admins)
    && (payload.owner instanceof Uint8Array ? hex(payload.owner) : '') === (record.owner instanceof Uint8Array ? hex(record.owner) : '')
    && String(payload.entryFee ?? '') === String(record.entryFee ?? '')
    && keys(payload.muted) === keys(record.muted);
}
const FORMER_PAIRS_MAX = 4_096;
const ownedPins = new WeakSet();
function pinLeaving(record, keys, at) {
  let pins = record.formerPairs ?? {};
  let changed = false;
  for (const key of keys) {
    const seat = groupMember(record, key);
    const pin = seat ? memberPin(seat) : null;
    if (!pin) continue;
    if (!ownedPins.has(pins)) { pins = { ...pins }; ownedPins.add(pins); }
    delete pins[hex(key)];
    pins[hex(key)] = { pin, at: Number(at) || 0 };
    changed = true;
  }
  if (!changed) return record;
  const ids = Object.keys(pins);
  for (const id of ids.slice(0, Math.max(0, ids.length - FORMER_PAIRS_MAX))) delete pins[id];
  return { ...record, formerPairs: pins };
}
function mergePins(held, carried, at) {
  if (!carried || typeof carried !== 'object') return held ?? {};
  let pins = held ?? {};
  for (const [id, pin] of Object.entries(carried)) {
    if (!HEX_ID.test(String(id)) || !PIN.test(String(pin)) || pins[id]) continue;
    if (!ownedPins.has(pins)) { pins = { ...pins }; ownedPins.add(pins); }
    pins[id] = { pin: String(pin), at: Number(at) || 0 };
  }
  const ids = Object.keys(pins);
  if (ids.length > FORMER_PAIRS_MAX) {
    if (!ownedPins.has(pins)) { pins = { ...pins }; ownedPins.add(pins); }
    for (const id of ids.slice(0, ids.length - FORMER_PAIRS_MAX)) delete pins[id];
  }
  return pins;
}
export function groupPinGone(record, seats, at) {
  const present = seats.filter((s) => s?.groupKey instanceof Uint8Array && !groupMember(record, s.groupKey));
  if (present.length === 0) return pinLeaving(record, seats.map((s) => s.groupKey), at);
  const withThem = { ...record, members: [...record.members, ...present] };
  const pinned = pinLeaving(withThem, present.map((s) => s.groupKey), at);
  return { ...record, formerPairs: pinned.formerPairs };
}
export function groupPinsForRoster(record) {
  return Object.fromEntries(Object.entries(record.formerPairs ?? {}).slice(-512).map(([id, held]) => [id, held.pin]));
}
const HEARD_PER_ADMIN = 512;
const HEARD_ADMINS_MAX = 64;
function hearFrom(heard, sender, said, valid, holdsIt = () => false) {
  if (!said || typeof said !== 'object') return heard ?? {};
  const fresh = Object.entries(said).slice(0, HEARD_PER_ADMIN).filter(([id, value]) => HEX_ID.test(String(id)) && valid(value) && !holdsIt(String(id), value));
  if (fresh.length === 0) return heard ?? {};
  const id = hex(sender);
  const held = { ...((heard ?? {})[id] ?? {}) };
  for (const [key, value] of fresh) { delete held[String(key)]; held[String(key)] = value; }
  const keys = Object.keys(held);
  for (const key of keys.slice(0, Math.max(0, keys.length - HEARD_PER_ADMIN))) delete held[key];
  const out = { ...(heard ?? {}) };
  delete out[id];
  out[id] = held;
  const writers = Object.keys(out);
  for (const writer of writers.slice(0, Math.max(0, writers.length - HEARD_ADMINS_MAX))) delete out[writer];
  return out;
}
const hearRemovals = (heard, sender, dated, own) => hearFrom(heard, sender, dated, (at) => Number.isFinite(Number(at)) && Number(at) > 0, (id, at) => Number(own?.[id] ?? 0) >= Number(at));
const pinAllows = (record, m) => {
  const held = (record.formerPairs ?? {})[hex(m.groupKey)];
  return !held || held.pin === memberPin(m);
};
const seatOf = (m) => { const pin = memberPin(m); return pin ? { ...m, p: pin } : { ...m }; };

function keepSeatedEntry(seated, claimed, record = null) {
  let x25519PublicKey = seated.x25519PublicKey ?? null;
  let mlKem768PublicKey = seated.mlKem768PublicKey ?? null;
  const seatedPin = typeof seated.p === 'string' && PIN.test(seated.p) ? seated.p : null;
  if (!hasKeyPair(seated) && hasKeyPair(claimed) && isValidMemberKeys(claimed)
    && (seatedPin ? memberPin(claimed) === seatedPin : (!record || pinAllows(record, claimed)))) {
    x25519PublicKey = claimed.x25519PublicKey;
    mlKem768PublicKey = claimed.mlKem768PublicKey;
  }
  const pin = seatedPin ?? memberPin({ x25519PublicKey, mlKem768PublicKey });
  return {
    ...seated,
    ...(pin ? { p: pin } : {}),
    wallet: seated.wallet ?? claimed.wallet ?? null,
    keyId: seated.keyId ?? claimed.keyId ?? null,
    name: seated.name ?? claimed.name ?? null,
    x25519PublicKey,
    mlKem768PublicKey,
  };
}

export function groupRekeyOf(row) {
  const envelope = row?.payload?.envelope;
  const generation = Number(row?.payload?.generation);
  if (!(envelope instanceof Uint8Array) || envelope.length < 12) return null;
  const magic = String.fromCharCode(envelope[0], envelope[1], envelope[2], envelope[3]);
  if (magic !== 'PGR1' && magic !== 'PGR2') return null;
  if (!Number.isSafeInteger(generation) || generation !== Number(row.generation ?? 0) + 1) return null;
  const named = (envelope[4] * 2 ** 24) + (envelope[5] << 16) + (envelope[6] << 8) + envelope[7];
  if (named !== generation) return null;
  return {
    k: storedRowKey(row), version: magic === 'PGR2' ? 2 : 1, generation, envelope, epoch: Number(row.epoch), stamp: controlOrder(row),
    sender: row.senderGroupKey, victim: row.payload.groupKey,
  };
}

export function groupRekeyNeed(record, { victim }) {
  const victimHex = victim instanceof Uint8Array ? hex(victim) : String(victim ?? '').toLowerCase();
  const out = new Set();
  for (const m of record.members ?? []) {
    if (!(m?.groupKey instanceof Uint8Array)) continue;
    const id = hex(m.groupKey);
    if (id === victimHex || !memberPin(m)) continue;
    if (hasKeyPair(m) && !groupMemberKeysWrappable(m)) continue;
    out.add(id);
  }
  return [...out].sort();
}

export const GROUP_MEMBERS_MAX = 1_024;

function rekeyAt(row, record) {
  const rekey = groupRekeyOf(row);
  return rekey ? { ...rekey, need: groupRekeyNeed(record, { victim: rekey.victim }) } : rekey;
}

function dropLeaving(record, keys) {
  if (!record.leaving || keys.every((k) => !(hex(k) in record.leaving))) return record;
  const leaving = { ...record.leaving };
  for (const k of keys) delete leaving[hex(k)];
  return { ...record, leaving, leavesToAck: (record.leavesToAck ?? []).filter((id) => !keys.some((k) => hex(k) === id)) };
}

function takeLeaves(record, row, fromOwner) {
  const also = Array.isArray(row.payload?.also) ? row.payload.also : [];
  if (also.length === 0) return record;
  let next = record;
  const stamp = controlOrder(row);
  const taken = [];
  for (const [key, at] of also) {
    if (!(key instanceof Uint8Array) || key.length !== 32 || sameKey(key, row.payload.groupKey) || !groupMember(next, key)) continue;
    if (next.owner && sameKey(next.owner, key)) continue;
    if (isGroupAdmin(next, key) && !fromOwner) continue;
    if (!groupMember(next, key)) continue;
    void at;
    next = pinLeaving(next, [key], stamp[0]);
    next = {
      ...next,
      members: next.members.filter((m) => !sameKey(m.groupKey, key)),
      admins: next.admins.filter((a) => !sameKey(a, key)),
      muted: (next.muted ?? []).filter((m) => !sameKey(m, key)),
      goneAt: noteGroupRemoval(next.goneAt, hex(key), stamp[0], { replace: true }),
    };
    taken.push(key);
  }
  if (taken.length === 0) return next;
  next = dropLeaving(next, taken);
  if (next.self instanceof Uint8Array && taken.some((k) => sameKey(k, next.self)) && !beforeThisMembership(next, row)) {
    next = { ...next, leftAt: Number(row.createdAt ?? row.payload?.sentAt ?? 0) || Number(row.payload?.sentAt ?? 0), leftUnsettled: true };
  }
  return appendControlLog(next, { ...logEntryOf(row, { keys: taken.map(hex) }), kind: GROUP_KIND.LEAVE });
}

export function applyGroupRows(record, rows) {
  const messages = [];
  const rekeys = [];
  const taken = new Set();
  let next = record;
  const control = [];
  for (const row of rows ?? []) {
    if (row.kind === GROUP_KIND.TEXT) { messages.push(row); continue; }
    control.push(row);
  }
  control.sort((a, b) => (beforeOther(a, b) ? -1 : 1));
  for (const row of control) {
    if (row.late === true || laneAhead(row) || closedLate(next, row)) {
      if (!laneAhead(row)) next = dropLateLink(next, row);
      continue;
    }
    if ((Number(row.kind) === GROUP_KIND.ROSTER || Number(row.kind) === GROUP_KIND.ADMIN) && Array.isArray(next.baseAt) && stampBefore(controlOrder(row), next.baseAt) && baseRead(next, row)
      && !(Number(row.kind) === GROUP_KIND.ADMIN && unreadTakenBefore(next, row))) {
      next = takeOwnerSeal(next, row.payload?.ownerSeal);
      const handover = Number(row.kind) === GROUP_KIND.ADMIN && groupRootIn(next.root) && isValidKeyCached(row.payload?.owner) && typeof row.payload?.link === 'string'
        && Array.isArray(row.payload?.admins) && row.payload.admins.some((a) => a instanceof Uint8Array && sameKey(a, row.payload.owner)) ? row.payload.owner : null;
      const linked = handover && !sameKey(groupRootOwner(next) ?? new Uint8Array(), handover) ? takeOwnerLink(next, row.senderGroupKey, handover, row.payload.link, linkPlaceOf(row)) : null;
      if (linked && linked !== next) next = { ...linked, owner: handover, muted: (linked.muted ?? []).filter((k) => !sameKey(k, handover)) };
      continue;
    }
    if (row.roster === true && Number(row.kind) !== GROUP_KIND.LEAVE && Array.isArray(next.baseAt) && stampBefore(controlOrder(row), next.baseAt) && baseRead(next, row) && baseWordTaken(next)
      && !unreadTakenBefore(next, row)) {
      if (Number(row.kind) === GROUP_KIND.ADMIT && adminAtRow(next, row)) next = noteSeatSeen(next, row);
      continue;
    }
    if (laterReadOnTarget(next, row, control)) continue;
    const fromAdmin = adminAtRow(next, row);
    const adminsBefore = next.admins;
    const logBefore = next.controlLog;
    const unbasedNoOwner = !next.owner && !Array.isArray(next.baseAt) && (next.awaitingBase === true || next.snapshotApplied === false);
    const cardWriter = typeof next.invitedBy === 'string' ? (next.snapshot?.admin instanceof Uint8Array ? next.snapshot.admin : unhexSafe(next.invitedBy)) : null;
    const fromOwner = next.owner ? sameKey(next.owner, row.senderGroupKey)
      : unbasedNoOwner ? (fromAdmin && cardWriter instanceof Uint8Array && cardWriter.length === 32 && sameKey(row.senderGroupKey, cardWriter)) : fromAdmin;
    let took = false;
    const own = next.self instanceof Uint8Array && sameKey(row.senderGroupKey, next.self);
    const rosterOwnersWord = Number(row.kind) === GROUP_KIND.ROSTER ? rosterIsOwnersWord(next, row, fromOwner) : fromOwner;
    switch (row.kind) {
      case GROUP_KIND.ROSTER: {
        const fromOwner = rosterOwnersWord;
        if (!fromAdmin) break;
        const asBase = next.foldingBase === storedRowKey(row);
        const seatedByHex = new Map(next.members.map((m) => [hex(m.groupKey), m]));
        const listedOnce = new Set();
        const members = row.payload.members.filter((m) => isValidKeyCached(m.groupKey) && !listedOnce.has(hex(m.groupKey)) && listedOnce.add(hex(m.groupKey)) && (seatedByHex.has(hex(m.groupKey)) || (asBase && pinAllows(next, m)))).map((m) => {
          const seated = seatedByHex.get(hex(m.groupKey));
          if (!seated) return seatOf(m);
          if (fromOwner && sameKey(m.groupKey, row.senderGroupKey) && !(next.self instanceof Uint8Array && sameKey(next.self, m.groupKey))) {
            return { ...keepSeatedEntry(seated, m, next), wallet: m.wallet ?? seated.wallet ?? null, keyId: m.keyId ?? seated.keyId ?? null, name: m.name ?? seated.name ?? null };
          }
          return keepSeatedEntry(seated, m, next);
        });
        if (!fromOwner || !asBase) {
          const listed = new Set(members.map((m) => hex(m.groupKey)));
          for (const seated of next.members) if (!listed.has(hex(seated.groupKey))) members.push({ ...seated });
        }
        const rosterAdmins = row.payload.admins.filter((a) => isValidKeyCached(a));
        if (rosterAdmins.length === 0) break;
        took = true;
        if (asBase) next = noteSeatSeen(next, row);
        const rosterOwner = row.payload.owner && isValidKeyCached(row.payload.owner) ? row.payload.owner : null;
        const ownerNext = !asBase ? (next.owner ?? null) : !next.owner ? (rosterOwner ?? null) : (fromOwner && rosterOwner ? rosterOwner : next.owner);
        const admins = fromOwner && asBase ? rosterAdmins : next.admins;
        const ownerEntry = next.owner ? groupMember(next, next.owner) : null;
        if (!fromOwner && ownerEntry && !members.some((m) => sameKey(m.groupKey, next.owner))) members.push({ ...ownerEntry });
        if (!fromOwner) {
          for (const admin of admins) {
            if (members.some((m) => sameKey(m.groupKey, admin))) continue;
            const seated = groupMember(next, admin);
            if (seated) members.push({ ...seated });
          }
        }
        if (members.length > GROUP_MEMBERS_MAX) {
          const seatedHere = members.filter((m) => seatedByHex.has(hex(m.groupKey)));
          const fresh = members.filter((m) => !seatedByHex.has(hex(m.groupKey)));
          members.splice(0, members.length, ...seatedHere, ...fresh.slice(0, Math.max(0, GROUP_MEMBERS_MAX - seatedHere.length)));
        }
        const madeHere = members.filter((m) => !seatedByHex.has(hex(m.groupKey))).map((m) => m.groupKey);
        const memberHexSet = new Set(members.map((m) => hex(m.groupKey)));
        next = pinLeaving(next, next.members.filter((m) => !memberHexSet.has(hex(m.groupKey))).map((m) => m.groupKey), controlOrder(row)[0]);
        const rosterAt = Number(controlOrder(row)[0]);
        const datedRemovals = Object.fromEntries(Object.entries(groupRemovalsIn(row.payload.removals ?? {})).map(([key, at]) => [key, Math.min(Number(at), rosterAt)]));
        const head = currentGroupEpoch(next);
        const ownKcRoster = own && next.snapshot?.kc === true && sameKey(next.snapshot.admin, row.senderGroupKey) && Number(next.snapshot.generation) === Number(row.generation ?? 0) && Number(next.snapshot.epoch) === Number(row.epoch) && Number(next.snapshot.seq) === Number(row.seq ?? 0);
        const kcRoster = ownKcRoster || row.payload.kc === true;
        const pointer = fromOwner && !kcRoster && head && Number(row.generation ?? -1) === Number(head.generation)
          && !(next.snapshot && Number(next.snapshot.generation) === Number(head.generation) && (Number(next.snapshot.epoch) > Number(row.epoch)
            || (Number(next.snapshot.epoch) === Number(row.epoch) && Number(next.snapshot.at ?? 0) > Number(controlOrder(row)[0] ?? 0))))
          ? { epoch: Number(row.epoch), generation: Number(row.generation), admin: row.senderGroupKey, seq: Number(row.seq ?? 0), parts: Math.max(1, Number(row.parts ?? 1)), at: Number(controlOrder(row)[0]) || 0, ...(row.payload.ownerSeal ? { sealed: true } : {}), ...(next.snapshot?.reads && next.snapshot.admin instanceof Uint8Array && sameKey(next.snapshot.admin, row.senderGroupKey) && Number(next.snapshot.generation) === Number(row.generation ?? 0) && Number(next.snapshot.epoch) === Number(row.epoch) && Number(next.snapshot.seq) === Number(row.seq ?? 0) ? { reads: next.snapshot.reads } : {}) }
          : null;
        next = {
          ...next,
          owner: ownerNext,
          name: asBase ? (row.payload.name ?? next.name) : next.name,
          avatar: asBase ? avatarPointerKeepingSecret(row.payload.avatar ?? next.avatar, next.avatar) : next.avatar,
          members,
          admins,
          muted: asBase && Array.isArray(row.payload.muted) ? groupMutedIn(row.payload.muted, { owner: ownerNext, admins, fromOwner, held: next.muted ?? [] }) : (next.muted ?? []),
          hidden: asBase && row.payload.hidden && typeof row.payload.hidden === 'object' ? groupHiddenForRoster(row.payload.hidden, GROUP_HIDDEN_MAX) : (next.hidden ?? {}),
          entryFee: row.payload.entryFee === undefined || !fromOwner || !asBase ? (next.entryFee ?? null) : row.payload.entryFee,
          ...(!asBase ? {} : fromOwner ? { removals: mergeGroupRemovals(next.removals, datedRemovals) } : { heardRemovals: hearRemovals(next.heardRemovals, row.senderGroupKey, datedRemovals, next.removals) }),
          ...(next.rosterUnread === true && (asBase || Array.isArray(next.baseAt)) && Number(row.generation ?? 0) === Number(currentGroupEpoch(next)?.generation ?? -1) ? { rosterUnread: false } : {}),
          ...(fromOwner && asBase ? { goneAt: mergeGroupRemovals(next.goneAt, datedRemovals), formerPairs: mergePins(next.formerPairs, row.payload.pins, rosterAt) } : {}),
          ...(pointer && !(!Array.isArray(next.baseAt) && (next.snapshotApplied === false || next.awaitingBase === true)) ? { snapshot: pointer, snapshotApplied: true } : {}),
          ...((fromOwner || own) && !kcRoster && head && head.speculative !== true && Number(row.generation ?? -1) === Number(head.generation)
            && (asBase || !(!Array.isArray(next.baseAt) && (next.snapshotApplied === false || next.awaitingBase === true))) ? namedOwnerBase(next, row) : {}),
        };
        next = takeOwnerSeal(next, row.payload.ownerSeal);
        if (!asBase && (Array.isArray(next.baseAt) || (next.awaitingBase !== true && next.rosterUnread !== true && next.snapshotApplied !== false)) && head
          && head.speculative !== true && Number(row.generation ?? -1) === Number(head.generation) && rosterAgrees(next, row.payload) && ownReads(next, row.generation)) {
          next = { ...next, agreedBase: { epoch: Number(row.epoch), generation: Number(row.generation), admin: row.senderGroupKey, seq: Number(row.seq ?? 0),
            parts: Math.max(1, Number(row.parts ?? 1)), at: Number(controlOrder(row)[0]) || 0, reads: ownReads(next, row.generation) } };
        }
        const seated = new Set(next.members.map((m) => hex(m.groupKey)));
        for (const entry of asBase ? (next.controlLog ?? []) : []) {
          if (coveredByAsOf(row.payload.asOf, entry)) continue;
          if (entry.kind === GROUP_KIND.ADMIN) continue;
          if ((entry.kind === GROUP_KIND.LEAVE || entry.kind === GROUP_KIND.REMOVE) && (entry.keys ?? []).length > 0) {
            const still = (entry.keys ?? []).filter((k) => !readmittedAfter(next, k, entry.stamp));
            if (still.length === 0) continue;
            next = replayEntry(next, { ...entry, keys: still }, seated);
            continue;
          }
          next = replayEntry(next, entry, seated);
        }
        {
          const standing = new Set(next.members.map((m) => hex(m.groupKey)));
          const stoodMembers = members.filter((m) => standing.has(hex(m.groupKey)) && !(Number(next.leaving?.[hex(m.groupKey)] ?? 0) > 0));
          if ((next.pendingInvites ?? []).some((invite) => rosterAt >= Number(invite.at ?? 0) && stoodMembers.some((m) => invitedAs(invite, m)))) {
            next = { ...next, pendingInvites: next.pendingInvites.filter((invite) => !(rosterAt >= Number(invite.at ?? 0) && stoodMembers.some((m) => invitedAs(invite, m)))) };
          }
          const stood = madeHere.filter((key) => standing.has(hex(key)));
          if (stood.length > 0) {
            next = noteSeated(next, stood, rosterAt);
            const stoodHex = new Set(stood.map((key) => hex(key)));
            if ((next.candidates ?? []).some((c) => stoodHex.has(hex(c.groupKey)) && answeredAt(c, rosterAt))) {
              next = { ...next, candidates: next.candidates.filter((c) => !(stoodHex.has(hex(c.groupKey)) && answeredAt(c, rosterAt))) };
            }
          }
        }
        break;
      }
      case GROUP_KIND.ADMIT: {
        if (!fromAdmin) break;
        took = true;
        const stamp = controlOrder(row);
        const goneAfter = (key) => {
          const gone = latestGoneStamps(next.controlLog ?? []).get(hex(key));
          return (Boolean(gone) && stampBefore(stamp, gone)) || Number(next.goneAt?.[hex(key)] ?? 0) > Number(stamp[0]);
        };
        const added = (row.payload.members ?? []).filter((m) => isValidKeyCached(m.groupKey) && !groupMember(next, m.groupKey) && !goneAfter(m.groupKey)
          && (fromOwner || pinAllows(next, m)));
        next = appendControlLog(next, logEntryOf(row, { members: (row.payload.members ?? []).filter((m) => isValidKeyCached(m.groupKey)).map(memberToLog) }));
        next = noteSeatSeen(next, row, { seated: next.self instanceof Uint8Array && added.some((m) => sameKey(m.groupKey, next.self)) });
        next = noteAskAnswered(next, row, stamp[0]);
        const answeredBy = (members) => (c) => members.some((m) => sameKey(m.groupKey, c.groupKey)) && answeredAt(c, stamp[0]);
        if (added.length === 0) break;
        const room = Math.max(0, GROUP_MEMBERS_MAX - next.members.length);
        if (room === 0) break;
        next = {
          ...noteSeated(next, added.slice(0, room).map((m) => m.groupKey), Number(stamp[0])),
          members: [...next.members, ...added.slice(0, room).map(seatOf)],
          pendingInvites: (next.pendingInvites ?? []).filter((invite) => !(Number(stamp[0]) >= Number(invite.at ?? 0) && added.some((m) => invitedAs(invite, m)))),
          candidates: (next.candidates ?? []).filter((c) => !answeredBy(added.slice(0, room))(c)),
        };
        break;
      }
      case GROUP_KIND.PROFILE: {
        if (!fromAdmin) break;
        took = true;
        const delta = {
          ...('name' in row.payload ? { name: groupNameIn(row.payload.name) ?? next.name } : {}),
          ...('avatar' in row.payload ? { avatar: avatarPointerKeepingSecret(row.payload.avatar, next.avatar) } : {}),
          ...('entryFee' in row.payload && fromOwner ? { entryFee: groupEntryFeeIn(row.payload.entryFee) } : {}),
        };
        next = appendControlLog({ ...next, ...delta }, logEntryOf(row, { profile: delta }));
        break;
      }
      case GROUP_KIND.LEAVE:
        if (!sameKey(row.senderGroupKey, row.payload.groupKey)) break;
        next = noteOwnLeaveChainAt(next, row);
        if (row.payload.waiting === true) break;
        took = true;
        const asDaily = row.roster !== true || !adminAtRow(next, row);
        if (!asDaily ? readmittedAfter(next, hex(row.payload.groupKey), controlOrder(row)) : departedAfter(next, hex(row.payload.groupKey), controlOrder(row))) break;
        if (sameKey(row.payload.groupKey, next.self) && beforeThisMembership(next, row) && asDaily) break;
        if (!asDaily && Array.isArray(next.baseAt) && stampBefore(controlOrder(row), next.baseAt) && groupMember(next, row.payload.groupKey) && baseRead(next, row)) break;
        if (asDaily) {
          if (!groupMember(next, row.payload.groupKey)) { took = false; break; }
          if (Number(next.leaving?.[hex(row.payload.groupKey)] ?? 0) > 0 && !sameKey(row.payload.groupKey, next.self)) { took = false; break; }
          if (Array.isArray(next.baseAt) && stampBefore(controlOrder(row), next.baseAt)) { took = false; break; }
          next = { ...next, leaving: { ...(next.leaving ?? {}), [hex(row.payload.groupKey)]: Number(controlOrder(row)[0]) } };
          if (sameKey(row.payload.groupKey, next.self)) next = { ...next, leftAt: Number(row.payload.sentAt ?? 0), leftUnsettled: true, leftHere: true };
          if (next.self && next.owner && sameKey(next.owner, next.self) && !(next.leavesToAck ?? []).includes(hex(row.payload.groupKey))) {
            next = { ...next, leavesToAck: [...(next.leavesToAck ?? []), hex(row.payload.groupKey)].slice(-GROUP_LEAVES_TO_ACK_MAX) };
          }
          break;
        }
        next = pinLeaving(next, [row.payload.groupKey], controlOrder(row)[0]);
        next = {
          ...next,
          members: next.members.filter((m) => !sameKey(m.groupKey, row.payload.groupKey)),
          admins: next.admins.filter((a) => !sameKey(a, row.payload.groupKey)),
          muted: (next.muted ?? []).filter((m) => !sameKey(m, row.payload.groupKey)),
        };
        next = dropLeaving(next, [row.payload.groupKey]);
        next = appendControlLog(next, logEntryOf(row, { keys: [hex(row.payload.groupKey)] }));
        next = { ...next, goneAt: noteGroupRemoval(next.goneAt, hex(row.payload.groupKey), controlOrder(row)[0], { replace: true }) };
        if (sameKey(row.payload.groupKey, next.self) && !beforeThisMembership(next, row)) next = { ...next, leftAt: Math.floor(Number(controlOrder(row)[0])) || Number(row.payload.sentAt ?? 0), leftUnsettled: true, leftHere: true };
        break;
      case GROUP_KIND.REMOVE:
        if (!fromAdmin) break;
        if (next.owner && sameKey(next.owner, row.payload.groupKey)) break;
        if (isGroupAdmin(next, row.payload.groupKey) && !fromOwner) break;
        took = true;
        next = takeLeaves(next, row, fromOwner);
        const writeDown = row.payload.leave === true;
        if (readmittedAfter(next, hex(row.payload.groupKey), controlOrder(row))) {
          next = appendControlLog(next, logEntryOf(row, { keys: [hex(row.payload.groupKey)], ...(writeDown ? { writeDown: true } : {}) }));
          if (!writeDown) next = { ...next, removals: noteGroupRemoval(next.removals, hex(row.payload.groupKey), controlOrder(row)[0]) };
          { const rekey = rekeyAt(row, next); if (rekey) rekeys.push(rekey); }
          break;
        }
        const seatedHere = Boolean(groupMember(next, row.payload.groupKey));
        next = pinLeaving(next, [row.payload.groupKey], controlOrder(row)[0]);
        next = {
          ...next,
          members: next.members.filter((m) => !sameKey(m.groupKey, row.payload.groupKey)),
          admins: next.admins.filter((a) => !sameKey(a, row.payload.groupKey)),
          muted: (next.muted ?? []).filter((m) => !sameKey(m, row.payload.groupKey)),
        };
        next = appendControlLog(next, logEntryOf(row, { keys: [hex(row.payload.groupKey)], ...(writeDown ? { writeDown: true } : {}) }));
        const recordsALeave = writeDown;
        if ((next.leavesToAck ?? []).includes(hex(row.payload.groupKey))) next = { ...next, leavesToAck: next.leavesToAck.filter((k) => k !== hex(row.payload.groupKey)) };
        next = dropLeaving(next, [row.payload.groupKey]);
        next = {
          ...next,
          ...(recordsALeave || !seatedHere ? {} : { removals: noteGroupRemoval(next.removals, hex(row.payload.groupKey), controlOrder(row)[0], { replace: true }) }),
          goneAt: noteGroupRemoval(next.goneAt, hex(row.payload.groupKey), controlOrder(row)[0], { replace: true }),
        };
        if (sameKey(row.payload.groupKey, next.self) && !beforeThisMembership(next, row)) {
          next = { ...next, leftAt: Number(row.createdAt ?? row.payload.sentAt ?? 0) || Number(row.payload.sentAt ?? 0), ...(recordsALeave ? {} : { removedAt: Number(row.payload.sentAt ?? 0) }), leftUnsettled: true };
        }
        if (row.payload.envelope) {
          { const rekey = rekeyAt(row, next); if (rekey) rekeys.push(rekey); }
        }
        break;
      case GROUP_KIND.ADMIN: {
        if (!fromOwner) break;
        const handover = row.payload.owner && isValidKeyCached(row.payload.owner) ? row.payload.owner : null;
        const partialRoom = next.awaitingBase === true || next.snapshotApplied === false;
        const admins = row.payload.admins.filter((a) => isValidKeyCached(a) && (partialRoom || groupMember(next, a) || (next.owner instanceof Uint8Array && sameKey(next.owner, a)) || (handover && sameKey(handover, a))));
        if (admins.length === 0) break;
        const handsOn = Boolean(handover && admins.some((a) => sameKey(a, handover)) && !(next.owner && sameKey(next.owner, handover)));
        if (handsOn && groupRootIn(next.root)) {
          const linked = takeOwnerLink(next, row.senderGroupKey, handover, row.payload.link, linkPlaceOf(row));
          if (!linked) break;
          next = linked;
        }
        if (handsOn) next = { ...next, muted: (next.muted ?? []).filter((k) => !sameKey(k, handover)) };
        took = true;
        const owner = handsOn ? handover : next.owner;
        next = appendControlLog({ ...next, admins, owner },
          logEntryOf(row, { admins: admins.map(hex), owner: owner ? hex(owner) : null }));
        next = takeOwnerSeal(next, row.payload.ownerSeal);
        break;
      }
      case GROUP_KIND.MUTE: {
        if (!fromAdmin) break;
        const target = row.payload.groupKey;
        if (!isValidKeyCached(target)) break;
        if (row.payload.lift) {
          took = true;
          if (!isGroupMuted(next, target)) {
            if (groupMember(next, target)) next = appendControlLog(next, logEntryOf(row, { keys: [hex(target)], lift: true, noop: !own }));
            break;
          }
          next = appendControlLog({ ...next, muted: (next.muted ?? []).filter((m) => !sameKey(m, target)) }, logEntryOf(row, { keys: [hex(target)], lift: true }));
          break;
        }
        if (next.owner && sameKey(next.owner, target)) break;
        if (isGroupAdmin(next, target) && !fromOwner) break;
        if (!groupMember(next, target)) break;
        took = true;
        if (isGroupMuted(next, target)) { next = appendControlLog(next, logEntryOf(row, { keys: [hex(target)], lift: false, noop: !own })); break; }
        next = appendControlLog({ ...next, muted: [...(next.muted ?? []), target] }, logEntryOf(row, { keys: [hex(target)], lift: false }));
        break;
      }
      case GROUP_KIND.HIDE: {
        if (!fromAdmin || !isGroupRowKey(row.payload.key)) break;
        took = true;
        const key = row.payload.key;
        const held = next.hidden ?? {};
        if (row.payload.lift) {
          if (!(key in held)) { next = appendControlLog(next, logEntryOf(row, { key, lift: true, noop: !own })); break; }
          const rest = { ...held }; delete rest[key];
          next = appendControlLog({ ...next, hidden: rest }, logEntryOf(row, { key, lift: true }));
          break;
        }
        if (key in held) { next = appendControlLog(next, logEntryOf(row, { key, lift: false, noop: !own })); break; }
        const hiddenAt = Number(row.createdAt ?? row.payload.sentAt ?? 0) || 0;
        const hidden = { ...held, [key]: { at: hiddenAt, excerpt: row.payload.excerpt ?? '' } };
        const keys = Object.keys(hidden);
        if (keys.length > GROUP_HIDDEN_MAX) delete hidden[keys.sort((a, b) => Number(hidden[a].at) - Number(hidden[b].at))[0]];
        next = appendControlLog({ ...next, hidden }, logEntryOf(row, { key, lift: false, excerpt: row.payload.excerpt ?? '', hiddenAt }));
        break;
      }
      default:
        break;
    }
    if (next.admins !== adminsBefore) {
      const was = new Set((adminsBefore ?? []).map((a) => hex(a)));
      if (next.admins.length !== was.size || next.admins.some((a) => !was.has(hex(a)))) next = { ...next, adminsChangedAt: Math.max(Number(next.adminsChangedAt ?? 0), Number(controlOrder(row)[0]) || 0) };
      const at = Number(row.kind) === GROUP_KIND.ADMIN ? controlOrder(row) : null;
      const since = {};
      for (const a of next.admins) { const k = hex(a); const held = was.has(k) ? next.adminSince?.[k] : at; if (Array.isArray(held)) since[k] = held; }
      next = { ...next, adminSince: since };
    }
    if (took) taken.add(storedRowKey(row));
    if (next.controlLog !== logBefore && Array.isArray(next.baseAt) && stampBefore(controlOrder(row), next.baseAt)) {
      const sid = hex(row.senderGroupKey ?? new Uint8Array());
      next = { ...next, controlLog: (next.controlLog ?? []).map((e) => (e.sender === sid && e.epoch === Number(row.epoch) && e.seq === Number(row.seq ?? 0) && e.kind === row.kind && Number(e.generation ?? 0) === Number(row.generation ?? 0) && e.top !== true ? { ...e, top: true } : e)) };
    }
  }
  if (next.self && next.leftAt && next.leftHere !== true && groupMember(next, next.self)) {
    const selfHex = hex(next.self);
    const admitted = latestAdmitStamps(next.controlLog ?? []).get(selfHex);
    const gone = latestGoneStamps(next.controlLog ?? []).get(selfHex);
    if (admitted && (!gone || stampBefore(gone, admitted)) && Number(admitted[0]) >= Number(next.leftAt)) {
      next = { ...next, leftAt: null, removedAt: null, leftUnsettled: false, leftHere: false };
    }
  }
  const pendingHandover = next.owner instanceof Uint8Array && (next.pendingControl ?? []).some((p) => Number(p?.kind) === GROUP_KIND.ADMIN && typeof p?.revert?.owner === 'string' && String(p.revert.owner).toLowerCase() !== hex(next.owner));
  if (next.owner instanceof Uint8Array && !pendingHandover && isGroupMuted(next, next.owner)) next = { ...next, muted: (next.muted ?? []).filter((k) => !sameKey(k, next.owner)) };
  const mutedHex = new Set((next.muted ?? []).map(hex));
  const hiddenKeys = next.hidden ?? {};
  const shown = messages.map((row) => {
    const key = groupMessageKey(row);
    const hidden = mutedHex.has(hex(row.senderGroupKey ?? new Uint8Array())) || Boolean(hiddenKeys[key]);
    return hidden ? { ...row, key, hidden: true } : { ...row, key };
  });
  shown.sort((a, b) => Number(a.payload?.sentAt ?? 0) - Number(b.payload?.sentAt ?? 0));
  return { record: next, messages: shown, rekeys, taken };
}



const EMPTY_REFOLDED = { members: [], admins: [], owner: null, name: null, avatar: null, muted: [], hidden: {}, entryFee: null, controlLog: [], removals: {}, goneAt: {}, leaving: {}, seatSeen: null, ownerSeal: null, adminSince: {} };

const REFOLDED_FIELDS = ['members', 'admins', 'owner', 'name', 'avatar', 'muted', 'hidden', 'entryFee', 'controlLog', 'removals', 'goneAt', 'leaving', 'seatSeen', 'ownerSeal', 'root', 'adminSince'];
const KEYED_KINDS = new Set([GROUP_KIND.ROSTER, GROUP_KIND.ADMIT]);
export const GROUP_CONTROL_ROWS_MAX_BYTES = GROUP_CONTROL_LOG_MAX_MEMBERS * 1024;

const toStoredValue = (value) => {
  if (value instanceof Uint8Array) return { $h: hex(value) };
  if (Array.isArray(value)) return value.map(toStoredValue);
  if (typeof value === 'bigint') return { $n: value.toString() };
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toStoredValue(v)]));
  return value;
};
const fromStoredValue = (value) => {
  if (Array.isArray(value)) return value.map(fromStoredValue);
  if (value && typeof value === 'object') {
    const keys = Object.keys(value);
    if (keys.length === 1 && typeof value.$h === 'string') return unhexSafe(value.$h) ?? new Uint8Array();
    if (keys.length === 1 && typeof value.$n === 'string') { try { return BigInt(value.$n); } catch { return 0n; } }
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromStoredValue(v)]));
  }
  return value;
};
const storedKeyOf = (value) => (value && typeof value.$h === 'string' ? unhexSafe(value.$h) : null);
const storedKeyHex = (value) => (value && typeof value.$h === 'string' ? value.$h.toLowerCase() : null);

const bareMember = (m) => {
  if (!m || typeof m !== 'object') return m;
  const { x25519PublicKey, mlKem768PublicKey, ...rest } = m;
  return rest;
};
const bareLogEntry = (e) => (Array.isArray(e?.members) ? { ...e, members: e.members.map((m) => { const { x, k, ...rest } = m ?? {}; return rest; }) } : e);

function refoldedFieldsOf(record) {
  const out = {};
  for (const field of REFOLDED_FIELDS) if (record?.[field] !== undefined) out[field] = record[field];
  return out;
}
function storedBaseOf(fields) {
  const out = { ...fields };
  if (Array.isArray(out.members)) out.members = out.members.map(bareMember);
  if (Array.isArray(out.controlLog)) out.controlLog = out.controlLog.map(bareLogEntry);
  return toStoredValue(out);
}
function firstBaseOf(record) {
  let chainOnly = record;
  for (const entry of [...(record.pendingControl ?? [])].reverse()) chainOnly = revertControl(chainOnly, entry);
  return refoldedFieldsOf(chainOnly);
}
function groupBaseOf(record) {
  return record.base && typeof record.base === 'object' ? fromStoredValue(record.base) : firstBaseOf(record);
}

const storedRowKey = (row) => `${Number(row.generation ?? 0)}.${Number(row.epoch ?? 0)}.${hex(row.senderGroupKey ?? new Uint8Array())}.${Number(row.seq ?? 0)}.${Number(row.kind)}`;
const loggedRowKey = (entry) => `${Number(entry.generation ?? 0)}.${Number(entry.epoch ?? 0)}.${String(entry.sender ?? '').toLowerCase()}.${Number(entry.seq ?? 0)}.${Number(entry.kind)}`;
const placeOf = (stamp, generation) => [stamp[0], stamp[1], stamp[2], Number(generation ?? 0), stamp[3]];
const storedPlace = (s) => placeOf(s.stamp, s.generation);
const rowPlace = (row) => placeOf(controlOrder(row), row.generation);
const byStoredStamp = (a, b) => (stampBefore(storedPlace(a), storedPlace(b)) ? -1 : 1);

function keysUpTo(list, max) {
  const out = [];
  const seen = new Set();
  for (const key of Array.isArray(list) ? list : []) {
    if (out.length >= max) break;
    if (!(key instanceof Uint8Array) || !isValidKeyCached(key) || seen.has(hex(key))) continue;
    seen.add(hex(key));
    out.push(key);
  }
  return out;
}
function keptRoster(payload) {
  const asOf = payload.asOf && typeof payload.asOf === 'object' ? Object.fromEntries(Object.entries(payload.asOf).slice(0, GROUP_MUTED_MAX)) : payload.asOf;
  return {
    ...payload,
    admins: keysUpTo(payload.admins, GROUP_MUTED_MAX),
    ...(Array.isArray(payload.muted) ? { muted: keysUpTo(payload.muted, 2 * GROUP_MUTED_MAX) } : {}),
    ...(payload.hidden && typeof payload.hidden === 'object' ? { hidden: groupHiddenForRoster(payload.hidden, GROUP_HIDDEN_MAX) } : {}),
    ...(payload.removals && typeof payload.removals === 'object' ? { removals: groupRemovalsForRoster(payload.removals, GROUP_REMOVALS_MAX) } : {}),
    ...(asOf !== undefined ? { asOf } : {}),
  };
}
function storeControlRow(row) {
  const kind = Number(row.kind);
  let payload = row.payload ?? {};
  if (KEYED_KINDS.has(kind) && Array.isArray(payload.members)) payload = { ...payload, members: payload.members.map((m) => { const pin = memberPin(m); return pin ? { ...bareMember(m), p: pin } : bareMember(m); }) };
  if (kind === GROUP_KIND.ROSTER) payload = keptRoster(payload);
  let env = null;
  if (kind === GROUP_KIND.REMOVE) {
    env = payload.envelope instanceof Uint8Array ? hex(payload.envelope) : null;
    payload = { ...payload, envelope: null };
  }
  const at = Number(row.createdAt ?? NaN);
  const stored = toStoredValue(payload);
  return {
    k: storedRowKey(row), kind, sender: hex(row.senderGroupKey ?? new Uint8Array()), epoch: Number(row.epoch ?? 0),
    generation: Number(row.generation ?? 0), seq: Number(row.seq ?? 0), parts: Math.max(1, Number(row.parts ?? 1)), stamp: controlOrder(row),
    ...(Number.isFinite(at) ? { createdAt: at } : {}), ...(row.roster === true ? { roster: true } : {}),
    ...(kind === GROUP_KIND.REMOVE && groupRekeyOf(row) ? { rekey: true } : {}), ...(row.late === true ? { late: true } : {}),
    size: JSON.stringify(stored).length, payload: stored, ...(env ? { env } : {}),
  };
}
function loadControlRow(stored, envelopes, pairOf = null) {
  let payload = fromStoredValue(stored.payload) ?? {};
  if (pairOf && KEYED_KINDS.has(Number(stored.kind)) && Array.isArray(payload.members)) {
    payload = { ...payload, members: payload.members.map((m) => {
      if (!(m?.groupKey instanceof Uint8Array) || hasKeyPair(m)) return m;
      const pair = pairOf(hex(m.groupKey));
      if (!pair || (typeof m.p === 'string' && pairPin(pair) !== m.p)) return m;
      return { ...m, x25519PublicKey: pair.x25519PublicKey, mlKem768PublicKey: pair.mlKem768PublicKey };
    }) };
  }
  if (Number(stored.kind) === GROUP_KIND.REMOVE) {
    const envelope = typeof stored.env === 'string' ? unhexSafe(stored.env) : (envelopes?.get(stored.k) ?? null);
    payload = { ...payload, envelope };
  }
  return {
    kind: Number(stored.kind), senderGroupKey: unhexSafe(stored.sender) ?? new Uint8Array(), epoch: Number(stored.epoch), generation: Number(stored.generation),
    seq: Number(stored.seq), parts: Number(stored.parts ?? 1), ...(Number.isFinite(Number(stored.createdAt ?? NaN)) ? { createdAt: Number(stored.createdAt) } : {}),
    ...(stored.roster ? { roster: true } : {}), ...(stored.late === true ? { late: true } : {}), payload,
  };
}

const HEX_ID = /^[0-9a-f]{64}$/;
function rekeyKeysIn(value) {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([g, v]) => Number.isInteger(Number(g)) && HEX_ID.test(String(v?.key ?? '')) && Number.isInteger(Number(v?.epoch)))
    .map(([g, v]) => [String(Number(g)), { key: String(v.key), epoch: Number(v.epoch) }]));
}
function keyChangeRefusedIn(value) {
  if (!value || typeof value !== 'object' || !HEX_ID.test(String(value.by ?? ''))) return null;
  return { by: String(value.by), generation: Number(value.generation ?? 0), at: Number(value.at ?? 0), ...(value.own === true ? { own: true } : {}) };
}
function recutTriesIn(value) {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value).filter(([k, n]) => HEX_ID.test(String(k)) && Number.isInteger(Number(n))).slice(-16).map(([k, n]) => [k, Number(n)]));
}
function heardIn(value, valid, as) {
  if (!value || typeof value !== 'object') return {};
  const out = {};
  for (const [admin, said] of Object.entries(value).slice(-HEARD_ADMINS_MAX)) {
    if (!HEX_ID.test(String(admin)) || !said || typeof said !== 'object') continue;
    const kept = Object.fromEntries(Object.entries(said).filter(([k, v]) => HEX_ID.test(String(k)) && valid(v)).slice(-HEARD_PER_ADMIN).map(([k, v]) => [String(k), as(v)]));
    if (Object.keys(kept).length > 0) out[String(admin)] = kept;
  }
  return out;
}
function invitedByIn(value) {
  const key = String(value ?? '').toLowerCase();
  return /^[0-9a-f]{64}$/.test(key) ? key : null;
}
function invitedFromIn(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null;
}
function cardRefusedIn(value) {
  return (Array.isArray(value) ? value : []).filter((d) => typeof d === 'string' && /^[0-9a-f]{16}$/.test(d)).slice(-16);
}
function baseSeatedIn(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.stamp) || value.stamp.length !== 4) return null;
  const generation = Number(value.generation);
  if (!Number.isSafeInteger(generation) || generation < 0) return null;
  return { generation, stamp: [Number(value.stamp[0]), Number(value.stamp[1]), String(value.stamp[2]), Number(value.stamp[3])] };
}
function leaveSentIn(value) {
  if (!value || typeof value !== 'object') return null;
  const generation = Number(value.generation);
  const at = Number(value.at);
  const chainAt = Number(value.chainAt);
  return Number.isSafeInteger(generation) && generation >= 0 && Number.isFinite(at) && at > 0
    ? { generation, at, ...(value.waiting === true ? { waiting: true } : {}), ...(Number.isSafeInteger(chainAt) && chainAt > 0 ? { chainAt } : {}) } : null;
}
function closedAtIn(value) {
  if (!value || typeof value !== 'object') return null;
  const kept = Object.entries(value).filter(([g, at]) => /^\d+$/.test(String(g)) && Number.isFinite(Number(at))).slice(-256).map(([g, at]) => [String(g), Number(at)]);
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}
function withdrawnAtIn(value) {
  if (!value || typeof value !== 'object') return null;
  const kept = Object.entries(value).filter(([k, at]) => /^[0-9a-f]{64}$/.test(String(k)) && Number.isFinite(Number(at)) && Number(at) > 0)
    .sort(([, x], [, y]) => Number(x) - Number(y)).slice(-1_024).map(([k, at]) => [String(k), Number(at)]);
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}
function ownerBaseIn(value) {
  if (!value || typeof value !== 'object') return null;
  const ok = Number.isInteger(Number(value.generation)) && Number(value.generation) >= 0 && Number.isInteger(Number(value.epoch)) && Number.isInteger(Number(value.dayEpoch))
    && Number.isInteger(Number(value.seq)) && HEX_ID.test(String(value.admin ?? '')) && HEX_ID.test(String(value.key ?? '')) && HEX_ID.test(String(value.rosterKey ?? ''));
  if (!ok) return null;
  return {
    generation: Number(value.generation), epoch: Number(value.epoch), seq: Number(value.seq), parts: Math.max(1, Number(value.parts ?? 1)),
    admin: String(value.admin), dayEpoch: Number(value.dayEpoch), key: String(value.key), rosterKey: String(value.rosterKey),
  };
}
const heardRemovalsIn = (value) => heardIn(value, (at) => Number.isFinite(Number(at)) && Number(at) > 0, Number);
function formerPairsIn(value) {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value).filter(([k, held]) => HEX_ID.test(String(k)) && PIN.test(String(held?.pin)) && Number.isFinite(Number(held?.at)))
    .slice(-FORMER_PAIRS_MAX).map(([k, held]) => [k, { pin: String(held.pin), at: Number(held.at) }]));
}
const lostRetryIn = (value) => (Array.isArray(value) ? value.map((e) => (typeof e === 'string' ? [e, 0] : e))
  .filter((e) => Array.isArray(e) && HEX_ID.test(String(e[0] ?? '').toLowerCase()) && Number.isFinite(Number(e[1])))
  .slice(-16).map((e) => [String(e[0]).toLowerCase(), Number(e[1]), ...(Number(e[2]) > 0 ? [Math.min(Number(e[2]), 64)] : [])]) : []);
function remadeAtIn(value) {
  if (!value || typeof value !== 'object') return null;
  const kept = Object.entries(value).filter(([k, at]) => HEX_ID.test(String(k)) && Number.isFinite(Number(at))).slice(-16).map(([k, at]) => [String(k), Number(at)]);
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}
const hexListIn = (value, max = 16) => (Array.isArray(value) ? value.map((v) => String(v).toLowerCase()).filter((v) => HEX_ID.test(v)).slice(-max) : []);
function leavingIn(value) {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value).filter(([k, at]) => HEX_ID.test(String(k)) && Number.isFinite(Number(at))).slice(-GROUP_MEMBERS_MAX).map(([k, at]) => [String(k), Number(at)]));
}
function reseatLeaversFromLog(record) {
  const left = new Map();
  for (const e of record.controlLog ?? []) {
    for (const key of e?.keys ?? []) {
      const id = String(key).toLowerCase();
      if (Number(e.kind) === GROUP_KIND.LEAVE) left.set(id, Number(e.stamp?.[0] ?? 0));
      else if (Number(e.kind) === GROUP_KIND.REMOVE) left.delete(id);
    }
    if (Number(e.kind) === GROUP_KIND.ADMIT) for (const m of e?.members ?? []) left.delete(String(m?.groupKey ?? '').toLowerCase());
  }
  if (left.size === 0) return record;
  const logged = new Map();
  for (const e of record.controlLog ?? []) for (const m of e?.members ?? []) if (typeof m?.groupKey === 'string') logged.set(m.groupKey.toLowerCase(), m);
  let next = record;
  for (const [id, at] of left) {
    if (id === (next.self instanceof Uint8Array ? hex(next.self) : '') || next.members.some((m) => hex(m.groupKey) === id)) continue;
    const kept = (next.controlKeys ?? {})[id];
    const seat = memberFromLog(logged.get(id) ?? (kept?.x && kept?.k ? { groupKey: id, x: kept.x, k: kept.k } : null));
    if (!seat || !groupMemberKeysWrappable(seat)) continue;
    let adminBefore = false;
    for (const e of next.controlLog ?? []) if (Number(e.kind) === GROUP_KIND.ADMIN && Number(e.stamp?.[0] ?? 0) <= at) adminBefore = (e.admins ?? []).map((a) => String(a).toLowerCase()).includes(id);
    next = {
      ...next,
      members: [...next.members, seatOf(seat)],
      ...(adminBefore && !next.admins.some((a) => hex(a) === id) ? { admins: [...next.admins, unhexSafe(id)] } : {}),
      controlLog: (next.controlLog ?? []).filter((e) => !(Number(e.kind) === GROUP_KIND.LEAVE && (e.keys ?? []).length === 1 && String(e.keys[0]).toLowerCase() === id)),
      leaving: { ...(next.leaving ?? {}), [id]: at },
      ...(next.self && next.owner && sameKey(next.owner, next.self) ? { leavesToAck: [...new Set([...(next.leavesToAck ?? []), id])].slice(-GROUP_LEAVES_TO_ACK_MAX) } : {}),
    };
  }
  return next;
}

function controlRowsIn(value) {
  return (Array.isArray(value) ? value : []).filter((s) => s && typeof s.k === 'string' && typeof s.sender === 'string' && Number.isInteger(Number(s.kind)) && Array.isArray(s.stamp));
}
const membersNamed = (s) => (KEYED_KINDS.has(Number(s.kind)) && Array.isArray(s.payload?.members) ? s.payload.members.length : 0);

function spillCount(stored, cursor) {
  const over = (scale, from) => {
    let rows = 0; let members = 0; let bytes = 0;
    for (let i = stored.length - 1; i >= from; i -= 1) {
      rows += 1; members += membersNamed(stored[i]); bytes += Number(stored[i].size ?? 0);
      if (rows > scale * GROUP_CONTROL_LOG_MAX || members > scale * GROUP_CONTROL_LOG_MAX_MEMBERS || bytes > scale * GROUP_CONTROL_ROWS_MAX_BYTES) return i + 1;
    }
    return from;
  };
  const hard = over(2, 0);
  let soft = over(1, hard);
  while (soft > hard && !(Number(stored[soft - 1].epoch) < Number(cursor))) soft -= 1;
  return soft;
}

function dropRefused(stored, keep = () => false) {
  let rows = stored.length;
  let members = stored.reduce((sum, s) => sum + membersNamed(s), 0);
  let bytes = stored.reduce((sum, s) => sum + Number(s.size ?? 0), 0);
  const fits = () => rows <= 2 * GROUP_CONTROL_LOG_MAX && members <= 2 * GROUP_CONTROL_LOG_MAX_MEMBERS && bytes <= 2 * GROUP_CONTROL_ROWS_MAX_BYTES;
  if (fits()) return stored;
  const dropped = new Set();
  for (const s of stored) {
    if (fits()) break;
    if (s.ok !== false || keep(s)) continue;
    dropped.add(s.k); rows -= 1; members -= membersNamed(s); bytes -= Number(s.size ?? 0);
  }
  return dropped.size === 0 ? stored : stored.filter((s) => !dropped.has(s.k));
}

const shownGeneration = (record) => (record.epochs ?? []).filter((e) => e.speculative !== true).reduce((top, e) => Math.max(top, Number(e.generation ?? 0)), 0);

function settleEnvelopes(stored, record) {
  const heldGeneration = shownGeneration(record);
  const selfHex = record.self instanceof Uint8Array ? hex(record.self) : null;
  const newest = new Map();
  for (const s of stored) {
    if (typeof s.env !== 'string' || s.rekey !== true || s.bad === true || s.roster !== true) continue;
    if (Number(s.payload?.generation ?? 0) <= heldGeneration || (selfHex && storedKeyHex(s.payload?.groupKey) === selfHex)) continue;
    newest.set(s.sender, [...(newest.get(s.sender) ?? []), s.k]);
  }
  const keep = new Set([...newest.values()].flat());
  return stored.map((s) => (keep.has(s.k) || (typeof s.env !== 'string' && s.need === undefined) ? s : (({ env, need, ...rest }) => rest)(s)));
}

export function settleGroupRekeyEnvelopes(record) {
  const held = controlRowsIn(record.controlRows);
  const settled = settleEnvelopes(held, record);
  return settled.some((s, i) => s !== held[i]) ? { ...record, controlRows: settled } : record;
}

const envelopeMemo = new Map();
function envelopeOf(s) {
  const held = envelopeMemo.get(s.k);
  if (held && held.text === s.env) return held.bytes;
  const bytes = unhexSafe(s.env);
  if (envelopeMemo.size >= 16) envelopeMemo.delete(envelopeMemo.keys().next().value);
  envelopeMemo.set(s.k, { text: s.env, bytes });
  return bytes;
}

export function pendingGroupRekeys(record) {
  const held = shownGeneration(record);
  const out = [];
  for (const s of controlRowsIn(record.controlRows)) {
    if (Number(s.kind) !== GROUP_KIND.REMOVE || s.rekey !== true || typeof s.env !== 'string' || s.ok === false || s.bad === true) continue;
    const generation = Number(s.payload?.generation ?? -1);
    if (!(generation > held)) continue;
    const envelope = envelopeOf(s);
    if (!envelope || envelope.length < 12) continue;
    const magic = String.fromCharCode(envelope[0], envelope[1], envelope[2], envelope[3]);
    out.push({
      k: s.k, version: magic === 'PGR2' ? 2 : 1, generation, envelope, epoch: Number(s.epoch), stamp: s.stamp,
      sender: unhexSafe(s.sender), victim: storedKeyOf(s.payload?.groupKey), ...(Array.isArray(s.need) ? { need: s.need.map(String) } : {}),
    });
  }
  return out;
}

export function pendingGroupRekeyStamps(record) {
  const held = shownGeneration(record);
  const out = [];
  for (const s of controlRowsIn(record.controlRows)) {
    if (Number(s.kind) !== GROUP_KIND.REMOVE || s.rekey !== true || typeof s.env !== 'string' || s.ok === false || s.bad === true) continue;
    const generation = Number(s.payload?.generation ?? -1);
    if (!(generation > held)) continue;
    out.push({ k: s.k, generation, epoch: Number(s.epoch), stamp: s.stamp });
  }
  return out;
}

export function markGroupRekeyBad(record, rowKey) {
  let changed = false;
  const controlRows = controlRowsIn(record.controlRows).map((s) => {
    if (s.k !== rowKey) return s;
    changed = true;
    const { env, need, ...rest } = s;
    return { ...rest, bad: true };
  });
  return changed ? { ...record, controlRows } : record;
}

export function groupGenerationClaim(record, generation, key) {
  const keyHex = key instanceof Uint8Array ? hex(key) : String(key ?? '').toLowerCase();
  const days = (record?.epochs ?? []).filter((e) => Number(e.generation) === Number(generation) && epochRoot(e) === keyHex);
  if (days.length === 0) return 'none';
  return days.some((e) => e.speculative === true) ? 'speculative' : 'held';
}

export function dropGroupGeneration(record, generation, key) {
  const keyHex = key instanceof Uint8Array ? hex(key) : String(key ?? '').toLowerCase();
  const epochs = (record.epochs ?? []).filter((e) => !(Number(e.generation) === Number(generation) && epochRoot(e) === keyHex));
  if (epochs.length === (record.epochs ?? []).length || epochs.length === 0) return record;
  const remains = epochs.some((e) => Number(e.generation) === Number(generation));
  if (remains) return { ...record, epochs };
  record = forgetClose(record, generation);
  if ((record.epochs ?? []).some((e) => Number(e.generation) === Number(generation) && epochRoot(e) === keyHex && e.speculative === true)) record = dropOwnRowsOfClaim(record, generation);
  const head = epochs.reduce((top, e) => (!top || Number(e.generation) > Number(top.generation) || (Number(e.generation) === Number(top.generation) && Number(e.epoch) > Number(top.epoch)) ? e : top), null);
  return {
    ...record, epochs,
    rosterKeys: Object.fromEntries(Object.entries(record.rosterKeys ?? {}).filter(([g]) => Number(g) !== Number(generation))),
    ...(record.rekeyKeys && typeof record.rekeyKeys === 'object' ? { rekeyKeys: Object.fromEntries(Object.entries(record.rekeyKeys).filter(([g]) => Number(g) !== Number(generation))) } : {}),
    ...(record.snapshot && Number(record.snapshot.generation) === Number(generation) ? { snapshot: null, snapshotApplied: true } : {}),
    rosterCursor: Math.min(Number(record.rosterCursor ?? head.epoch), Number(head.epoch)),
  };
}

export function groupLeaveReadGenerations(record, from, own = null) {
  const starts = new Map(Object.entries(record?.rekeyKeys ?? {}).map(([g, v]) => [Number(g), Number(v?.epoch)]));
  const held = [...new Set([...(record?.epochs ?? []).map((e) => Number(e.generation)), ...starts.keys(), ...Object.keys(record?.rosterKeys ?? {}).map(Number)])]
    .filter((g) => Number.isSafeInteger(g) && g >= 0).sort((x, y) => x - y);
  const began = new Map([...starts].filter(([, day]) => Number.isSafeInteger(day)));
  for (const [g, at] of Object.entries(record?.closedAt ?? {})) {
    const next = Number(g) + 1;
    const day = groupEpochFromSeconds(Number(at));
    if (Number.isSafeInteger(next) && Number.isSafeInteger(day) && !(began.get(next) <= day)) began.set(next, day);
  }
  return held.filter((g) => g === own || ![...began].some(([later, day]) => later > g && day < Number(from)))
    .map((generation) => ({ generation, first: Number.isSafeInteger(starts.get(generation)) ? Math.max(Number(from), starts.get(generation)) : Number(from) }));
}

export function noteGroupRekeyKey(record, generation, key, epoch) {
  if (!(key instanceof Uint8Array) || !Number.isInteger(Number(generation)) || !Number.isInteger(Number(epoch))) return record;
  const held = record.rekeyKeys ?? {};
  if (held[String(generation)]?.key === hex(key)) return record;
  const next = { ...held, [String(generation)]: { key: hex(key), epoch: Number(epoch) } };
  const kept = Object.keys(next).map(Number).sort((x, y) => y - x).slice(0, 8);
  return { ...record, rekeyKeys: Object.fromEntries(kept.map((g) => [String(g), next[String(g)]])) };
}

function withKeyPairs(record, held, keys) {
  const seats = new Map();
  for (const m of held.members ?? []) if (hasKeyPair(m)) seats.set(hex(m.groupKey), m);
  let changed = false;
  const members = record.members.map((m) => {
    if (hasKeyPair(m)) return m;
    const id = hex(m.groupKey);
    const fits = (pair) => !(typeof m.p === 'string' && PIN.test(m.p)) || pairPin(pair) === m.p;
    const seat = seats.get(id);
    if (seat && fits(seat)) { changed = true; return { ...m, x25519PublicKey: seat.x25519PublicKey, mlKem768PublicKey: seat.mlKem768PublicKey }; }
    const kept = keys[id];
    const x = kept ? unhexSafe(kept.x) : null;
    const k = kept ? unhexSafe(kept.k) : null;
    if (x && k && fits({ x25519PublicKey: x, mlKem768PublicKey: k })) { changed = true; return { ...m, x25519PublicKey: x, mlKem768PublicKey: k }; }
    return m;
  });
  return changed ? { ...record, members } : record;
}

function keyPairsKept(stored, base, record, { held, added, keys }) {
  const referenced = new Set();
  for (const s of stored) for (const m of (KEYED_KINDS.has(Number(s.kind)) ? s.payload?.members ?? [] : [])) { const id = storedKeyHex(m?.groupKey); if (id) referenced.add(id); }
  for (const m of base?.members ?? []) { const id = storedKeyHex(m?.groupKey); if (id) referenced.add(id); }
  for (const e of base?.controlLog ?? []) for (const m of e?.members ?? []) if (typeof m?.groupKey === 'string') referenced.add(m.groupKey.toLowerCase());
  const seated = new Set(record.members.filter(hasKeyPair).map((m) => hex(m.groupKey)));
  const need = [...referenced].filter((id) => !seated.has(id));
  if (need.length === 0) return {};
  const found = new Map();
  const offer = (id, x, k) => { if (!found.has(id) && typeof x === 'string' && typeof k === 'string') found.set(id, { x, k }); };
  const wanted = new Set(need);
  for (const id of need) if (keys?.[id]) offer(id, keys[id].x, keys[id].k);
  for (const m of held.members ?? []) { const id = hex(m.groupKey); if (wanted.has(id) && hasKeyPair(m)) offer(id, hex(m.x25519PublicKey), hex(m.mlKem768PublicKey)); }
  for (const row of added) {
    for (const m of (KEYED_KINDS.has(Number(row.kind)) ? row.payload?.members ?? [] : [])) {
      if (!(m?.groupKey instanceof Uint8Array) || !hasKeyPair(m)) continue;
      const id = hex(m.groupKey);
      if (wanted.has(id)) offer(id, hex(m.x25519PublicKey), hex(m.mlKem768PublicKey));
    }
  }
  for (const e of [...(held.controlLog ?? []), ...(record.controlLog ?? [])]) for (const m of e?.members ?? []) { const id = String(m?.groupKey ?? '').toLowerCase(); if (wanted.has(id)) offer(id, m.x, m.k); }
  for (const p of held.pendingControl ?? []) {
    for (const m of [p.victim, ...(p.members ?? [])]) { const id = String(m?.groupKey ?? '').toLowerCase(); if (wanted.has(id)) offer(id, m.x, m.k); }
  }
  return Object.fromEntries(found);
}

function takeBackRefusedRemovals(record, stored) {
  let next = record;
  const selfHex = next.self instanceof Uint8Array ? hex(next.self) : null;
  for (const s of stored) {
    if (Number(s.kind) !== GROUP_KIND.REMOVE || s.ok !== false) continue;
    const generation = Number(s.payload?.generation ?? -1);
    if (Array.isArray(next.baseAt) && Number(next.baseGeneration ?? -1) >= generation && stampBefore(s.stamp, next.baseAt)) {
      const row = loadControlRow(s, null);
      if (baseRead(next, row) && baseWordTaken(next) && !unreadTakenBefore(next, row)) continue;
    }
    const stamp = JSON.stringify(s.stamp);
    const roots = new Set(next.epochs.filter((e) => Number(e.generation) === generation && Array.isArray(e.stamp) && JSON.stringify(e.stamp) === stamp).map(epochRoot));
    if (roots.size > 0) {
      const epochs = next.epochs.filter((e) => !(Number(e.generation) === generation && roots.has(epochRoot(e))));
      const remains = epochs.some((e) => Number(e.generation) === generation);
      if (!remains) next = forgetClose(next, generation);
      next = {
        ...next, epochs,
        rosterKeys: remains ? (next.rosterKeys ?? {}) : Object.fromEntries(Object.entries(next.rosterKeys ?? {}).filter(([g]) => Number(g) !== generation)),
        ...(!remains && next.rekeyKeys && typeof next.rekeyKeys === 'object'
          ? { rekeyKeys: Object.fromEntries(Object.entries(next.rekeyKeys).filter(([g]) => Number(g) !== generation)) } : {}),
        ...(next.snapshot && Number(next.snapshot.generation) === generation && !remains ? { snapshot: null, snapshotApplied: true } : {}),
        rosterCursor: Math.min(Number(next.rosterCursor ?? s.epoch), Number(s.epoch)),
      };
    }
  }
  if (selfHex && next.removedAt) {
    const mine = stored.filter((s) => Number(s.kind) === GROUP_KIND.REMOVE && storedKeyHex(s.payload?.groupKey) === selfHex);
    if (mine.length > 0 && mine.every((s) => s.ok === false) && groupMember(next, next.self)) next = { ...next, leftAt: null, removedAt: null, leftUnsettled: false };
  }
  return next;
}

export function foldGroupRows(record, rows, options = {}) {
  const carry = carriedPastBase(record, rows);
  const out = foldGroupRowsOnce(record, rows, options);
  const folded = carry ? { ...out, record: carry(out.record) } : out;
  return { ...folded, record: ownerByChain(folded.record) };
}

const chainKeysMemo = new Map();
export function groupRootKeys(record) {
  const root = groupRootIn(record?.root);
  if (!root || !(record.groupId instanceof Uint8Array)) return null;
  const memo = `${hex(record.groupId)}|${root.f}|${root.l.map((link) => link.join('.')).join(',')}`;
  if (chainKeysMemo.has(memo)) return chainKeysMemo.get(memo);
  const bytes = groupRootBytes(root);
  const keys = groupOwnerChainKeys({ groupId: record.groupId, founderKey: bytes.founderKey, links: bytes.links });
  if (chainKeysMemo.size > 256) chainKeysMemo.clear();
  chainKeysMemo.set(memo, keys);
  return keys;
}
export function groupRootOwner(record) {
  const keys = groupRootKeys(record);
  return keys ? keys[keys.length - 1] : null;
}
function ownerByChain(record, { admin = true } = {}) {
  const owner = groupRootOwner(record);
  if (!owner) return record;
  const admins = !admin || (record.admins ?? []).some((a) => sameKey(a, owner)) ? record.admins : [...(record.admins ?? []), owner];
  return record.owner instanceof Uint8Array && sameKey(record.owner, owner) && admins === record.admins ? record : { ...record, owner, admins };
}
const linkPlaceOf = (row) => `${Number(row.generation ?? 0)}.${Number(row.epoch ?? 0)}.${Number(row.seq ?? 0)}`;
function takeOwnerLink(record, sender, nextOwner, link, place) {
  const root = groupRootIn(record.root);
  const keys = groupRootKeys(record);
  if (!root || !keys || typeof link !== 'string') return null;
  if (root.l.some(([key, sig]) => key === hex(nextOwner) && sig === link)) return record;
  const head = keys[keys.length - 1];
  if (!(sender instanceof Uint8Array) || !sameKey(sender, head) || root.l.length >= 64) return null;
  if (!verifyGroupOwnerLink({ groupId: record.groupId, index: keys.length, prevKey: head, nextKey: nextOwner, signature: unhex(link) })) return null;
  return { ...record, root: { ...root, l: [...root.l, [hex(nextOwner), link, place]] } };
}
function ownerAtRows(record, rows) {
  const root = groupRootIn(record?.root);
  const keys = groupRootKeys(record);
  if (!root || !keys || root.l.length === 0) return record;
  let first = root.l.length;
  for (const row of rows ?? []) {
    if (Number(row?.kind) !== GROUP_KIND.ADMIN || typeof row.payload?.link !== 'string' || !isValidKeyCached(row.payload?.owner)) continue;
    if (laneAhead(row)) continue;
    const late = row.late === true || closedLate(record, row);
    if (!late && Array.isArray(record.baseAt) && stampBefore(controlOrder(row), record.baseAt) && baseRead(record, row)) continue;
    const place = linkPlaceOf(row);
    const at = root.l.findIndex(([key, sig, from]) => key === hex(row.payload.owner) && sig === row.payload.link && from === place);
    if (at >= 0 && at < first && sameKey(keys[at], row.senderGroupKey)) first = at;
  }
  return first === root.l.length ? record : { ...record, owner: keys[first] };
}
function keptRowsOwner(record) {
  const root = groupRootIn(record?.root);
  const keys = groupRootKeys(record);
  if (!root || !keys || root.l.length === 0) return record;
  let last = -1;
  for (const s of record.controlRows ?? []) {
    if (Number(s.kind) !== GROUP_KIND.ADMIN || s.ok !== true) continue;
    const link = fromStoredValue(s.payload)?.link;
    if (typeof link !== 'string') continue;
    const at = root.l.findIndex(([, sig]) => sig === link);
    if (at > last && s.sender === hex(keys[at])) last = at;
  }
  return last < 0 || last === root.l.length - 1 ? record : { ...record, owner: keys[last + 1] };
}
function dropLateLink(record, row) {
  if (Number(row?.kind) !== GROUP_KIND.ADMIN || typeof row.payload?.link !== 'string' || !isValidKeyCached(row.payload?.owner)) return record;
  const root = groupRootIn(record.root);
  const keys = groupRootKeys(record);
  if (!root || !keys) return record;
  const place = linkPlaceOf(row);
  const at = root.l.findIndex(([key, sig, from]) => key === hex(row.payload.owner) && sig === row.payload.link && from === place);
  return at < 0 || !sameKey(keys[at], row.senderGroupKey) ? record : { ...record, root: { ...root, l: root.l.slice(0, at) } };
}

function carriedPastBase(record, rows) {
  const baseTop = Array.isArray(record.baseTop) ? record.baseTop : null;
  if (!baseTop || !(record.owner instanceof Uint8Array)) return null;
  const rosters = (rows ?? []).filter((row) => row?.kind === GROUP_KIND.ROSTER && sameKey(record.owner, row.senderGroupKey) && !stampBefore(baseTop, rowPlace(row)));
  if (rosters.length === 0) return null;
  return (held) => {
    let next = held;
    for (const row of rosters) {
      const rosterAt = Number(controlOrder(row)[0]);
      const dated = Object.fromEntries(Object.entries(groupRemovalsIn(row.payload?.removals ?? {})).map(([key, at]) => [key, Math.min(Number(at), rosterAt)]));
      if (Object.keys(dated).length > 0) next = { ...next, removals: mergeGroupRemovals(next.removals, dated), goneAt: mergeGroupRemovals(next.goneAt, dated) };
    }
    return next;
  };
}

function foldGroupRowsOnce(record, rows, { envelopes = null, again = false } = {}) {
  const pointer = record.snapshotApplied === false && record.snapshot?.admin instanceof Uint8Array ? record.snapshot : null;
  const pointerDay = pointer ? (rows ?? []).filter((r) => r?.kind === GROUP_KIND.ROSTER && Number(r.generation ?? 0) === Number(pointer.generation)
    && Number(r.epoch) === Number(pointer.epoch) && sameKey(r.senderGroupKey, pointer.admin)) : [];
  const pointedRow = pointerDay.find((r) => Number(pointer.seq) === 0 || Number(r.seq) === Number(pointer.seq))
    ?? [...pointerDay].sort((a, b) => Number(b.seq ?? 0) - Number(a.seq ?? 0))[0] ?? null;
  const bases = !pointedRow && !Array.isArray(record.baseAt) && (record.awaitingBase === true || pointer)
    ? [...(rows ?? [])].filter((r) => r?.kind === GROUP_KIND.ROSTER && Array.isArray(r.payload?.members) && Array.isArray(r.payload?.admins)
      && Number(r.generation ?? 0) === Number(currentGroupEpoch(record)?.generation ?? -1))
      .sort((a, b) => (beforeOther(a, b) ? 1 : -1))
    : [];
  const restoring = !pointedRow && record.rosterUnread === true && record.owner instanceof Uint8Array;
  const handovers = restoring && bases.length > 0 ? [...(rows ?? [])].filter((r) => Number(r.kind) === GROUP_KIND.ADMIN && isValidKeyCached(r.payload?.owner)
    && !sameKey(r.payload.owner, r.senderGroupKey)).sort((a, b) => (beforeOther(a, b) ? -1 : 1)) : [];
  const reached = handovers.length > 0 ? applyGroupRows({ ...record, controlRows: [], pendingControl: [] }, handovers).record : record;
  const ownerNow = reached.owner instanceof Uint8Array ? reached.owner : record.owner;
  const cardKey = record.snapshot?.admin instanceof Uint8Array ? record.snapshot.admin : (typeof record.invitedBy === 'string' ? unhexSafe(record.invitedBy) : null);
  const ownersWord = (r) => (ownerNow instanceof Uint8Array ? sameKey(r.senderGroupKey, ownerNow) : !(cardKey instanceof Uint8Array && cardKey.length === 32 && typeof record.invitedBy === 'string') || sameKey(r.senderGroupKey, cardKey));
  const plain = (r) => r.payload?.kc !== true;
  const writtenBy = (key) => (r) => key instanceof Uint8Array && sameKey(r.senderGroupKey, key);
  const cardWriter = pointer ? null : record.snapshot?.admin instanceof Uint8Array ? record.snapshot.admin : unhexSafe(String(record.invitedBy ?? ''));
  const besideOwnPointer = Boolean(pointer) && Number(record.memberSince ?? 0) > 0 && typeof record.invitedBy !== 'string';
  const firstRoster = besideOwnPointer ? null : bases.find((r) => plain(r) && ownersWord(r))
    ?? (!pointer && record.awaitingBase === true ? (bases.find(writtenBy(cardWriter)) ?? bases.find(ownersWord) ?? bases.find(writtenBy(record.self))) : null) ?? null;
  const pointed = pointedRow ?? firstRoster;
  if (pointed) {
    const rooted = Boolean(groupRootKeys(record));
    const firstState = Array.isArray(record.baseAt) ? null : groupBaseOf(record);
    const preBase = firstState && !(firstState.owner instanceof Uint8Array) ? withKeyPairs({ ...record, ...EMPTY_REFOLDED, ...firstState }, record, record.controlKeys ?? {}) : record;
    const start = rooted && record.rosterUnread !== true ? { ...preBase, owner: null, admins: [...(preBase.admins ?? []).filter((a) => !sameKey(a, pointed.senderGroupKey)), pointed.senderGroupKey] } : preBase;
    const ownersBefore = restoring ? (rows ?? []).filter((r) => r !== pointed && (Number(r.kind) === GROUP_KIND.PROFILE || Number(r.kind) === GROUP_KIND.ADMIN)
      && beforeOther(r, pointed)) : [];
    const seated = ownersBefore.length > 0 ? applyGroupRows(start, ownersBefore).record : start;
    const folded = foldGroupRows(asGroupBaseRow({ ...seated, controlRows: [], pendingControl: [], snapshotApplied: true, awaitingBase: false }, pointed), [pointed], { envelopes }).record;
    const taken = { ...folded, admins: (folded.admins ?? []).filter((a) => groupMember(folded, a) || (folded.owner instanceof Uint8Array && sameKey(folded.owner, a))) };
    const baseOnly = groupBaseFromSnapshot({ ...taken, controlRows: record.controlRows, pendingControl: record.pendingControl ?? [], snapshotApplied: true }, pointed,
      pointedRow && pointedRow === pointed && pointer?.reads && Number(pointedRow.seq ?? 0) === Number(pointer.seq) ? pointer.reads : null);
    const seatsSelf = typeof record.invitedBy === 'string' && record.letIn !== true && record.self instanceof Uint8Array
      && /^[0-9a-f]{64}$/i.test(record.invitedBy) && (hex(pointed.senderGroupKey ?? new Uint8Array()) === record.invitedBy.toLowerCase()
        || (ownerNow instanceof Uint8Array && sameKey(pointed.senderGroupKey, ownerNow)))
      && (pointed.payload?.members ?? []).some((m) => m?.groupKey instanceof Uint8Array && sameKey(m.groupKey, record.self));
    const based = seatsSelf && Array.isArray(baseOnly.baseAt) ? { ...baseOnly, baseSeated: { generation: Number(pointed.generation ?? 0), stamp: baseOnly.baseAt } } : baseOnly;
    const heldSeats = new Map(); for (const m of record.members ?? []) { if (hasKeyPair(m) && !heldSeats.has(hex(m.groupKey))) heldSeats.set(hex(m.groupKey), m); }
    const pairOfHeld = (id) => { const seat = heldSeats.get(id); if (seat) return seat; const pair = (record.controlKeys ?? {})[id]; const x = pair ? unhexSafe(pair.x) : null; const k = pair ? unhexSafe(pair.k) : null; return x && k ? { x25519PublicKey: x, mlKem768PublicKey: k } : null; };
    const heldBefore = preBase !== record ? controlRowsIn(record.controlRows).filter((s) => !stampBefore(rowPlace(pointed), storedPlace(s)) && s.k !== storedRowKey(pointed))
      .map((s) => loadControlRow(s, envelopes, pairOfHeld)).filter((row) => !(stampBefore(controlOrder(row), based.baseAt) && baseRead(based, row))
      || (Number(row.kind) === GROUP_KIND.REMOVE && record.self instanceof Uint8Array && row.payload?.groupKey instanceof Uint8Array && sameKey(row.payload.groupKey, record.self))) : [];
    return foldGroupRows(based, [...heldBefore, ...(rows ?? []).filter((r) => r !== pointed)], { envelopes, again: controlRowsIn(based.controlRows).length > 0 || heldBefore.length > 0 });
  }
  const baseTop = Array.isArray(record.baseTop) ? record.baseTop : null;
  const texts = [];
  const control = [];
  for (const row of rows ?? []) {
    if (row?.kind === GROUP_KIND.TEXT) texts.push(row);
    else if (row && (row.roster === true || row.kind === GROUP_KIND.LEAVE)) control.push(row);
  }
  const held = controlRowsIn(record.controlRows);
  const known = new Set(held.map((s) => s.k));
  const inBase = new Set(((record.base && typeof record.base === 'object' ? record.base.controlLog : record.controlLog) ?? []).map(loggedRowKey));
  for (const key of Array.isArray(record.baseRows) ? record.baseRows : []) inBase.add(String(key).replace(/[!~]$/, ''));
  const added = [];
  for (const read of control) {
    let row = read;
    if (laneAhead(row)) continue;
    if (row.kind === GROUP_KIND.LEAVE && row.payload?.waiting === true) continue;
    if (closedLate(record, row)) row = { ...row, late: true };
    let key = storedRowKey(row);
    if (envelopes && row.kind === GROUP_KIND.REMOVE && row.payload?.envelope instanceof Uint8Array) envelopes.set(key, row.payload.envelope);
    if (known.has(key) || inBase.has(key)) continue;
    if (row.kind === GROUP_KIND.ROSTER && baseTop && !stampBefore(baseTop, rowPlace(row))) {
      if (record.rosterUnread === true && adminAtRow(record, row) && Number(row.generation ?? 0) === Number(currentGroupEpoch(record)?.generation ?? -1)) record = { ...record, rosterUnread: false };
      if (adminAtRow(record, row)) {
        const rosterAt = Number(controlOrder(row)[0]);
        if (record.owner instanceof Uint8Array && sameKey(record.owner, row.senderGroupKey)) record = { ...record, formerPairs: mergePins(record.formerPairs, row.payload?.pins, rosterAt) };
        else {
          const dated = Object.fromEntries(Object.entries(groupRemovalsIn(row.payload?.removals ?? {})).map(([key, at]) => [key, Math.min(Number(at), rosterAt)]));
          if (Object.keys(dated).length > 0) record = { ...record, heardRemovals: hearRemovals(record.heardRemovals, row.senderGroupKey, dated, record.removals) };
        }
      }
      row = { ...row, kind: GROUP_KIND.ADMIT, payload: { members: row.payload?.members ?? [], sentAt: row.payload?.sentAt } };
      key = storedRowKey(row);
      if (known.has(key) || inBase.has(key)) continue;
    }
    known.add(key);
    added.push(row);
  }
  if (added.length === 0 && !again) return { ...applyGroupRows(record, texts), refolded: false };
  const latest = held.length > 0 ? storedPlace(held[held.length - 1]) : null;
  const start = keptRowsOwner(record);
  const inOrder = !again && (record.pendingControl ?? []).length === 0 && (latest === null || added.every((row) => stampBefore(latest, rowPlace(row))))
    && ownerAtRows(start, added) === start;
  const addedKeys = new Set(added.map(storedRowKey));
  let stored = [...held, ...added.map(storeControlRow)].sort(byStoredStamp);
  let folded;
  if (inOrder) folded = applyGroupRows(start, [...added, ...texts]);
  else {
    const from = withKeyPairs(ownerByChain({ ...record, ...EMPTY_REFOLDED, ...groupBaseOf(record) }, { admin: false }), record, record.controlKeys ?? {});
    const seats = new Map(record.members.filter(hasKeyPair).map((m) => [hex(m.groupKey), m]));
    const kept = record.controlKeys ?? {};
    const pairOf = (id) => {
      const seat = seats.get(id);
      if (seat) return seat;
      const pair = kept[id];
      const x = pair ? unhexSafe(pair.x) : null;
      const k = pair ? unhexSafe(pair.k) : null;
      return x && k ? { x25519PublicKey: x, mlKem768PublicKey: k } : null;
    };
    const replayRows = [...stored.filter((s) => !addedKeys.has(s.k)).map((s) => loadControlRow(s, envelopes, pairOf)), ...added, ...texts];
    const agreedAgain = record.agreedBase?.admin instanceof Uint8Array && replayRows.some((r) => Number(r?.kind) === GROUP_KIND.ROSTER && r.senderGroupKey instanceof Uint8Array
      && sameKey(r.senderGroupKey, record.agreedBase.admin) && Number(r.generation ?? 0) === Number(record.agreedBase.generation)
      && Number(r.epoch) === Number(record.agreedBase.epoch) && Number(r.seq ?? 0) === Number(record.agreedBase.seq));
    const again = applyGroupRows(ownerAtRows(agreedAgain ? { ...from, agreedBase: null } : from, replayRows), replayRows);
    folded = { ...again, record: withKeyPairs(again.record, record, record.controlKeys ?? {}) };
  }
  const judged = inOrder ? addedKeys : new Set(stored.map((s) => s.k));
  const needOf = new Map(folded.rekeys.filter((r) => Array.isArray(r.need)).map((r) => [r.k, r.need]));
  stored = stored.map((s) => {
    const marked = judged.has(s.k) ? (({ w: _w, ...rest }) => ({ ...rest, ok: folded.taken.has(s.k) }))(s) : s;
    return needOf.has(s.k) ? { ...marked, need: needOf.get(s.k) } : marked;
  });
  let next = inOrder ? folded.record : takeBackRefusedRemovals(folded.record, stored);
  let base = record.base && typeof record.base === 'object' ? record.base : storedBaseOf(firstBaseOf(record));
  let baseRows = Array.isArray(record.baseRows) ? record.baseRows : [];
  let top = baseTop;
  const selfHexKept = record.self instanceof Uint8Array ? hex(record.self) : null;
  const lostGenerations = new Set([...(record.generationLost ?? []), ...(next.generationLost ?? [])].map((l) => Number(l.generation)));
  const ownOwed = (s) => selfHexKept !== null && s.sender === selfHexKept && s.rekey === true && lostGenerations.has(Number(s.payload?.generation));
  const heldChains = [record.root, next.root, fromStoredValue(base)?.root].map((root) => ({ root: groupRootIn(root), keys: groupRootIn(root) ? groupRootKeys({ ...record, root }) : null }));
  const takesBack = (s) => {
    if (Number(s.kind) !== GROUP_KIND.ADMIN) return false;
    const link = fromStoredValue(s.payload)?.link;
    if (typeof link !== 'string') return false;
    const place = linkPlaceOf(s);
    return heldChains.some(({ root, keys }) => root && keys && root.l.some(([, sig, from], i) => sig === link && from === place && keys[i] && hex(keys[i]) === String(s.sender).toLowerCase()));
  };
  stored = dropRefused(stored, (s) => ownOwed(s) || takesBack(s));
  const behindFrom = record.previousRoster && Number.isFinite(Number(record.previousRoster.from)) ? Number(record.previousRoster.from) : Infinity;
  const spill = spillCount(stored, Math.min(Number(record.rosterCursor ?? 0), behindFrom));
  if (spill > 0) {
    const selfHexSpill = record.self instanceof Uint8Array ? hex(record.self) : null;
    const unshown = new Set((next.epochs ?? []).filter((e) => e.speculative === true).map((e) => Number(e.generation)));
    const stillToJudge = (s) => (typeof s.env === 'string' && s.rekey === true && s.bad !== true && s.ok !== false)
      || (selfHexSpill !== null && s.sender === selfHexSpill && s.rekey === true && unshown.has(Number(s.payload?.generation)))
      || (selfHexSpill !== null && s.sender === selfHexSpill && unshown.has(Number(s.generation))) || ownOwed(s);
    const held = stored.slice(0, spill).filter(stillToJudge);
    const spilled = stored.slice(0, spill).filter((s) => !held.includes(s));
    const spilledRows = spilled.map((s) => loadControlRow(s, null));
    const metRows = [...spilledRows, ...stored.filter((s) => !spilled.includes(s) && Number(s.kind) === GROUP_KIND.ADMIN).map((s) => loadControlRow(s, null))];
    const onBase = applyGroupRows(ownerAtRows({ ...record, ...EMPTY_REFOLDED, ...fromStoredValue(base) }, metRows), spilledRows).record;
    base = storedBaseOf(refoldedFieldsOf(onBase));
    const logged = new Set((onBase.controlLog ?? []).map(loggedRowKey));
    baseRows = [...baseRows, ...spilled.filter((s) => !logged.has(s.k)).map((s) => s.k)].slice(-GROUP_CONTROL_LOG_MAX);
    const newest = spilled.length > 0 ? storedPlace(spilled[spilled.length - 1]) : null;
    top = !newest || (top && !stampBefore(top, newest)) ? top : newest;
    stored = [...held, ...stored.slice(spill)];
  }
  stored = settleEnvelopes(stored, next);
  const controlKeys = keyPairsKept(stored, base, next, { held: record, added, keys: record.controlKeys ?? {} });
  next = { ...next, base, baseRows, controlRows: stored, controlKeys, ...(top ? { baseTop: top } : {}) };
  return { ...folded, record: next, refolded: !inOrder };
}

function baseAsOfIn(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  for (const [lane, at] of Object.entries(value).slice(0, 64)) {
    if (!/^[0-9a-f]{64}$/.test(String(lane)) || !at || typeof at !== 'object') continue;
    const epoch = Number(at.epoch); const seq = Number(at.seq); const g = Number(at.g ?? 0);
    if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(seq) || !Number.isSafeInteger(g)) continue;
    out[String(lane)] = { epoch, seq, g };
  }
  return Object.keys(out).length > 0 ? out : null;
}
function baseRead(record, row) {
  const at = record?.baseAsOf?.[hex(row.senderGroupKey ?? new Uint8Array())];
  if (!at) return false;
  const g = Number(row.generation ?? 0);
  if (g !== Number(at.g ?? 0)) return g < Number(at.g ?? 0);
  return Number(row.epoch) < Number(at.epoch) || (Number(row.epoch) === Number(at.epoch) && Number(row.seq ?? 0) <= Number(at.seq));
}
export function asGroupBaseRow(record, row) {
  return { ...record, foldingBase: storedRowKey(row) };
}
export function groupBaseFromSnapshot(record, snapshotRow, pointerReads = null) {
  const chainOwner = groupRootOwner(record);
  const unnamed = chainOwner && snapshotRow && Array.isArray(snapshotRow.payload?.admins) && !snapshotRow.payload.admins.some((a) => a instanceof Uint8Array && sameKey(a, chainOwner));
  const base = storedBaseOf(refoldedFieldsOf(unnamed ? { ...record, admins: (record.admins ?? []).filter((a) => !sameKey(a, chainOwner)) } : record));
  const { baseTop, foldingBase: _folding, awaitingBase: _awaiting, ...rest } = record;
  const after = snapshotRow ? controlRowsIn(record.controlRows).filter((s) => stampBefore(rowPlace(snapshotRow), storedPlace(s))) : [];
  return {
    ...rest, base, baseRows: snapshotRow ? [storedRowKey(snapshotRow)] : [], controlRows: after,
    ...(snapshotRow ? { baseAt: controlOrder(snapshotRow), baseAsOf: pointerReads && typeof pointerReads === 'object' ? readsAsBase(pointerReads) : baseAsOfIn(snapshotRow.payload?.asOf), baseGeneration: Number(snapshotRow.generation ?? 0) } : {}),
    controlKeys: keyPairsKept(after, base, record, { held: record, added: [], keys: {} }),
  };
}

export function groupEverAdmins(record) {
  const keys = new Map();
  const add = (key) => { if (key instanceof Uint8Array && key.length === 32 && isValidKeyCached(key)) keys.set(hex(key), key); };
  const base = record.base && typeof record.base === 'object' ? record.base : null;
  for (const a of record.admins ?? []) add(a);
  for (const a of base?.admins ?? []) add(storedKeyOf(a));
  for (const lane of Object.keys(record.baseAsOf ?? {})) add(unhexSafe(lane));
  const owners = new Set();
  const ownerOf = (key) => { if (key instanceof Uint8Array) owners.add(hex(key)); };
  ownerOf(record.owner);
  ownerOf(base ? storedKeyOf(base.owner) : null);
  for (const e of [...(base?.controlLog ?? []), ...(record.controlLog ?? [])]) {
    if (Number(e?.kind) !== GROUP_KIND.ADMIN) continue;
    for (const a of e.admins ?? []) add(unhexSafe(String(a)));
    if (typeof e.owner === 'string') { const owner = unhexSafe(e.owner); add(owner); ownerOf(owner); }
  }
  const writers = record.owner instanceof Uint8Array ? new Set([hex(record.owner)]) : (owners.size > 0 ? owners : new Set(keys.keys()));
  for (const s of controlRowsIn(record.controlRows)) {
    if (Number(s.kind) !== GROUP_KIND.ROSTER || s.ok === false || !writers.has(String(s.sender).toLowerCase())) continue;
    for (const a of s.payload?.admins ?? []) add(storedKeyOf(a));
    add(storedKeyOf(s.payload?.owner));
  }
  return [...keys.values()].slice(0, GROUP_MUTED_MAX);
}


export function snapshotForRevert(snapshot) {
  if (!snapshot) return null;
  const admin = snapshot.admin instanceof Uint8Array ? hex(snapshot.admin) : (typeof snapshot.admin === 'string' ? snapshot.admin : hex(bytesLikeToArray(snapshot.admin) ?? new Uint8Array()));
  return { epoch: Number(snapshot.epoch), generation: Number(snapshot.generation), admin, seq: Number(snapshot.seq), parts: Number(snapshot.parts), at: Number(snapshot.at ?? 0), ...(snapshot.sealed === true ? { sealed: true } : {}), ...(snapshot.kc === true ? { kc: true } : {}) };
}

export function snapshotFromRevert(stored) {
  if (!stored) return null;
  const admin = stored.admin instanceof Uint8Array ? stored.admin : (typeof stored.admin === 'string' ? unhexSafe(stored.admin) : bytesLikeToArray(stored.admin));
  if (!(admin instanceof Uint8Array) || admin.length !== 32) return null;
  return { epoch: Number(stored.epoch), generation: Number(stored.generation), admin, seq: Number(stored.seq), parts: Number(stored.parts), at: Number(stored.at ?? 0), ...(stored.sealed === true ? { sealed: true } : {}), ...(stored.kc === true ? { kc: true } : {}) };
}

function bytesLikeToArray(value) {
  if (!value || typeof value !== 'object') return null;
  const keys = Object.keys(value);
  if (keys.length === 0 || keys.length > 64 || keys.some((k) => !/^\d+$/.test(k))) return null;
  const out = new Uint8Array(keys.length);
  for (let i = 0; i < keys.length; i += 1) { const b = Number(value[i]); if (!Number.isInteger(b) || b < 0 || b > 255) return null; out[i] = b; }
  return out;
}

export function createPerKeyLock() {
  const chains = new Map();
  return (key, fn) => {
    const id = String(key);
    const previous = chains.get(id) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    chains.set(id, next.catch(() => {}));
    return next;
  };
}

function groupFieldValue(record, field) {
  switch (field) {
    case 'admins': return (record.admins ?? []).map(hex).sort().join(',');
    case 'owner': return record.owner instanceof Uint8Array ? hex(record.owner) : '';
    case 'muted': return (record.muted ?? []).map(hex).sort().join(',');
    case 'hidden': return Object.keys(record.hidden ?? {}).sort().join(',');
    case 'removals': return JSON.stringify(Object.entries(record.removals ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    case 'name': return String(record.name ?? '');
    case 'avatar': return JSON.stringify(record.avatar ?? null);
    case 'entryFee': return String(record.entryFee ?? '');
    case 'snapshot': return JSON.stringify(snapshotForRevert(record.snapshot));
    case 'admitsSinceSnapshot': return String(Number(record.admitsSinceSnapshot ?? 0));
    case 'rosterCursor': return String(record.rosterCursor ?? '');
    default: return undefined;
  }
}

export function notePendingControl(record, entry) {
  const applied = {};
  for (const field of Object.keys(entry.revert ?? {})) {
    const value = groupFieldValue(record, field);
    if (value !== undefined) applied[field] = value;
  }
  return { ...record, pendingControl: [...(record.pendingControl ?? []), { ...entry, applied, at: Number(entry.at ?? 0) }] };
}

export function settlePendingControl(record, { rosterRows = [], cleanEpochs = [], cleanLanes = null, nowSec = 0, confirmAfterS = GROUP_CONTROL_CONFIRM_S, abandonAfterS = GROUP_CONTROL_ABANDON_S } = {}) {
  const pending = record.pendingControl ?? [];
  if (pending.length === 0) return { record, reverted: [] };
  const own = new Set((rosterRows ?? [])
    .filter((row) => row?.roster && sameKey(row.senderGroupKey, record.self))
    .map((row) => `${Number(row.generation ?? 0)}.${Number(row.epoch)}.${Number(row.seq)}.${Number(row.kind)}`));
  const selfHex = record.self instanceof Uint8Array ? hex(record.self) : null;
  const refused = new Set(controlRowsIn(record.controlRows).filter((s) => s.ok === false && selfHex && s.sender === selfHex)
    .map((s) => `${Number(s.generation)}.${Number(s.epoch)}.${Number(s.seq)}.${Number(s.kind)}`));
  for (const row of rosterRows ?? []) {
    if (row?.roster && sameKey(row.senderGroupKey, record.self) && (closedLate(record, row) || laneAhead(row))) refused.add(`${Number(row.generation ?? 0)}.${Number(row.epoch)}.${Number(row.seq)}.${Number(row.kind)}`);
  }
  const clean = new Set((cleanEpochs ?? []).map(Number));
  const lanes = cleanLanes ? new Set([...cleanLanes].map(String)) : null;
  const readClean = (entry) => (lanes ? lanes.has(`${Number(entry.generation ?? 0)}.${Number(entry.epoch)}`) : clean.has(Number(entry.epoch)));
  let next = record;
  const keep = [];
  const reverted = [];
  for (const entry of pending) {
    const mark = `${Number(entry.generation ?? 0)}.${Number(entry.epoch)}.${Number(entry.seq)}`;
    const refusedHere = refused.has(`${mark}.${Number(entry.kind)}`);
    if (own.has(`${mark}.${Number(entry.kind)}`) && !refusedHere) continue;
    if (!refusedHere) {
      const age = Number(nowSec) - Number(entry.at ?? 0);
      const overdue = age > Number(confirmAfterS);
      const abandoned = age > Number(abandonAfterS);
      if (!(overdue && readClean(entry)) && !abandoned) { keep.push(entry); continue; }
    }
    next = revertControl(next, entry);
    reverted.push(entry);
  }
  next = { ...next, pendingControl: keep };
  for (const entry of reverted) {
    if (Number(entry.kind) !== GROUP_KIND.REMOVE || !entry.rekey) continue;
    const generation = Number(entry.rekey.generation);
    if (!(next.epochs ?? []).some((e) => Number(e.generation) === generation)) next = dropOwnRowsOfClaim(next, generation);
  }
  const refusedOne = reverted.some((entry) => refused.has(`${Number(entry.generation ?? 0)}.${Number(entry.epoch)}.${Number(entry.seq)}.${Number(entry.kind)}`));
  if (reverted.length > 0) next = { ...next, lastControlFailure: { kind: reverted[reverted.length - 1].kind, at: Number(nowSec), ...(refusedOne ? { refused: true } : {}) } };
  return { record: next, reverted };
}

function revertControl(record, entry) {
  const revert = entry.revert ?? {};
  let next = record;
  const untouched = (field) => !entry.applied || !(field in entry.applied) || groupFieldValue(record, field) === entry.applied[field];
  const selfHex = record.self instanceof Uint8Array ? hex(record.self) : '';
  const loggedByOther = (kinds, keyHex) => (record.controlLog ?? []).some((e) => kinds.includes(e.kind) && e.sender !== selfHex
    && ((e.keys ?? []).map((k) => String(k).toLowerCase()).includes(keyHex) || (e.members ?? []).some((m) => String(m?.groupKey ?? '').toLowerCase() === keyHex)));
  const otherSays = (kind, about, lift) => {
    let newest = null;
    for (const e of record.controlLog ?? []) if (e.kind === kind && e.sender !== selfHex && about(e)) newest = e;
    return Boolean(newest) && Boolean(newest.lift) === lift;
  };
  switch (entry.kind) {
    case GROUP_KIND.ADMIT: {
      const departed = (keyHex) => {
        let last = null;
        for (const e of record.controlLog ?? []) {
          if ((Number(e.kind) === GROUP_KIND.REMOVE || Number(e.kind) === GROUP_KIND.LEAVE) && (e.keys ?? []).some((k) => String(k).toLowerCase() === keyHex)) last = e;
        }
        return last;
      };
      const admittedByOther = (keyHex) => {
        const gone = departed(keyHex);
        return (record.controlLog ?? []).some((e) => e.kind === GROUP_KIND.ADMIT && e.sender !== selfHex && (!gone || stampBefore(gone.stamp, e.stamp))
          && (e.members ?? []).some((m) => String(m?.groupKey ?? '').toLowerCase() === keyHex));
      };
      const added = (entry.members ?? []).map(memberFromLog).filter(Boolean)
        .filter((m) => !admittedByOther(hex(m.groupKey)));
      next = {
        ...next,
        members: next.members.filter((m) => !added.some((a) => sameKey(a.groupKey, m.groupKey))),
        candidates: [...(next.candidates ?? []), ...added.filter((a) => !(next.candidates ?? []).some((c) => sameKey(c.groupKey, a.groupKey))).map((a) => ({ ...a, at: Number(entry.at ?? 0), signed: true }))],
        admitsSinceSnapshot: Math.max(0, Number(next.admitsSinceSnapshot ?? 0) - added.length),
        accessOwed: (next.accessOwed ?? []).filter((o) => !added.some((a) => hex(a.groupKey) === o.groupKey)),
      };
      break;
    }
    case GROUP_KIND.REMOVE: {
      const victim = entry.victim ? memberFromLog(entry.victim) : null;
      const victimGoneOtherwise = victim ? loggedByOther([GROUP_KIND.REMOVE, GROUP_KIND.LEAVE], hex(victim.groupKey)) : false;
      if (victim && !victimGoneOtherwise && !groupMember(next, victim.groupKey)) next = { ...next, members: [...next.members, victim] };
      if (victim && !victimGoneOtherwise && entry.victimWasAdmin && !isGroupAdmin(next, victim.groupKey)) next = { ...next, admins: [...next.admins, victim.groupKey] };
      if (entry.rekey) {
        const lostHex = String(entry.rekey.key ?? '').toLowerCase();
        const generation = Number(entry.rekey.generation);
        const epochs = next.epochs.filter((e) => !(e.generation === generation && lostHex && epochRoot(e) === lostHex));
        const generationRemains = epochs.some((e) => e.generation === generation);
        next = {
          ...next,
          epochs,
          rosterKeys: generationRemains ? (next.rosterKeys ?? {}) : Object.fromEntries(Object.entries(next.rosterKeys ?? {}).filter(([g]) => Number(g) !== generation)),
        };
        if ('snapshot' in revert && untouched('snapshot')) next = { ...next, snapshot: snapshotFromRevert(revert.snapshot) };
        if ('admitsSinceSnapshot' in revert && untouched('admitsSinceSnapshot')) next = { ...next, admitsSinceSnapshot: Number(revert.admitsSinceSnapshot ?? 0) };
        if ('rosterCursor' in revert && untouched('rosterCursor')) next = { ...next, rosterCursor: revert.rosterCursor ?? next.rosterCursor };
      }
      if ('removals' in revert && untouched('removals')) next = { ...next, removals: groupRemovalsIn(revert.removals) };
      if (typeof entry.ackOf === 'string' && /^[0-9a-f]{64}$/.test(entry.ackOf) && !groupMember(next, unhexSafe(entry.ackOf))
        && !(next.leavesToAck ?? []).includes(entry.ackOf)) next = { ...next, leavesToAck: [...(next.leavesToAck ?? []), entry.ackOf].slice(-GROUP_LEAVES_TO_ACK_MAX) };
      break;
    }
    case GROUP_KIND.ADMIN: {
      if ((record.controlLog ?? []).some((e) => e.kind === GROUP_KIND.ADMIN && e.sender === selfHex
        && (Number(e.epoch) > Number(entry.epoch) || (Number(e.epoch) === Number(entry.epoch) && Number(e.seq) > Number(entry.seq))))) break;
      let newestAdmins = null;
      for (const e of record.controlLog ?? []) if (e.kind === GROUP_KIND.ADMIN) newestAdmins = e;
      const handedTo = String(entry.applied?.owner ?? '');
      if (typeof revert.owner === 'string' && handedTo && revert.owner.toLowerCase() !== handedTo
        && typeof newestAdmins?.owner === 'string' && newestAdmins.owner.toLowerCase() === handedTo) break;
      if (Array.isArray(revert.admins) && untouched('admins')) next = { ...next, admins: revert.admins.map(unhexSafe).filter(Boolean) };
      if ('owner' in revert && untouched('owner')) next = { ...next, owner: revert.owner ? unhexSafe(revert.owner) ?? next.owner : null };
      break;
    }
    case GROUP_KIND.ROSTER:
      if ('snapshot' in revert && untouched('snapshot')) next = { ...next, snapshot: snapshotFromRevert(revert.snapshot) };
      if ('admitsSinceSnapshot' in revert && untouched('admitsSinceSnapshot')) next = { ...next, admitsSinceSnapshot: Number(revert.admitsSinceSnapshot ?? 0) };
      next = { ...next, rosterOwed: true };
      break;
    case GROUP_KIND.PROFILE:
      if ('avatar' in revert && untouched('avatar')) next = { ...next, avatar: revert.avatar ?? null };
      if ('name' in revert && untouched('name')) next = { ...next, name: revert.name ?? null };
      if ('entryFee' in revert && untouched('entryFee')) next = { ...next, entryFee: groupEntryFeeIn(revert.entryFee) };
      break;
    case GROUP_KIND.MUTE: {
      if (!Array.isArray(revert.muted)) break;
      const notOwner = (key) => !(next.owner instanceof Uint8Array && sameKey(next.owner, key));
      if (untouched('muted')) { next = { ...next, muted: revert.muted.map(unhexSafe).filter(Boolean).filter(notOwner) }; break; }
      const before = new Set(revert.muted.map((k) => String(k).toLowerCase()));
      const after = new Set(String(entry.applied?.muted ?? '').split(',').filter(Boolean));
      const about = (k) => (e) => (e.keys ?? []).some((x) => String(x).toLowerCase() === k);
      let muted = (next.muted ?? []).filter((m) => { const k = hex(m); return !(after.has(k) && !before.has(k) && !otherSays(GROUP_KIND.MUTE, about(k), false)); });
      for (const k of before) {
        if (after.has(k) || otherSays(GROUP_KIND.MUTE, about(k), true)) continue;
        const key = unhexSafe(k);
        if (key && groupMember(next, key) && notOwner(key) && !muted.some((m) => sameKey(m, key))) muted = [...muted, key];
      }
      next = { ...next, muted };
      break;
    }
    case GROUP_KIND.HIDE: {
      if (!revert.hidden || typeof revert.hidden !== 'object') break;
      if (untouched('hidden')) { next = { ...next, hidden: groupHiddenIn(revert.hidden) }; break; }
      const beforeMap = groupHiddenIn(revert.hidden);
      const after = new Set(String(entry.applied?.hidden ?? '').split(',').filter(Boolean));
      const about = (key) => (e) => e.key === key;
      const hidden = { ...(next.hidden ?? {}) };
      for (const key of after) if (!(key in beforeMap) && !otherSays(GROUP_KIND.HIDE, about(key), false)) delete hidden[key];
      for (const key of Object.keys(beforeMap)) if (!after.has(key) && !otherSays(GROUP_KIND.HIDE, about(key), true) && !(key in hidden)) hidden[key] = beforeMap[key];
      next = { ...next, hidden };
      break;
    }
    default:
      break;
  }
  return next;
}

export function memberForLog(member) { return memberToLog(member); }

export function groupNextGeneration(record) {
  return Number(currentGroupEpoch(record)?.generation ?? 0) + 1;
}

export function groupRemovalPlan(record, victimGroupKey, { entryBytes = 1156, headerBytes = 44 } = {}) {
  const stays = record.members.filter((m) => !sameKey(m.groupKey, victimGroupKey));
  const wrappable = stays.filter((m) => groupMemberKeysWrappable(m));
  return {
    stays,
    wrappable,
    missingKeys: stays.length - wrappable.length,
    bytes: headerBytes + wrappable.length * entryBytes,
    generation: groupNextGeneration(record),
  };
}


const memberHexMemo = new WeakMap();
const memoHex = (bytes) => {
  if (!(bytes instanceof Uint8Array)) return hex(bytes);
  let s = memberHexMemo.get(bytes);
  if (s === undefined) { s = hex(bytes); memberHexMemo.set(bytes, s); }
  return s;
};

export function avatarPointerKeepingSecret(incoming, held) {
  if (!incoming || !held || incoming.key || !held.key) return incoming ?? null;
  const same = Number(incoming.epoch) === Number(held.epoch) && Number(incoming.seq) === Number(held.seq)
    && Number(incoming.parts) === Number(held.parts) && String(incoming.hash).toLowerCase() === String(held.hash).toLowerCase();
  return same ? { ...incoming, key: held.key } : incoming;
}

export function mergeGroupRecordRows(current, legacy) {
  if (!current || !legacy || String(current.groupId ?? '').toLowerCase() !== String(legacy.groupId ?? '').toLowerCase()) return current;
  const rootOf = (e) => String(typeof e?.root === 'string' ? e.root : (e?.key ?? '')).toLowerCase();
  const roots = new Map();
  for (const e of current.epochs ?? []) {
    const g = Number(e.generation ?? 0);
    if (!roots.has(g)) roots.set(g, new Set());
    roots.get(g).add(rootOf(e));
  }
  const held = new Set((current.epochs ?? []).map((e) => `${Number(e.epoch)}.${Number(e.generation ?? 0)}`));
  const added = [];
  for (const e of legacy.epochs ?? []) {
    const g = Number(e.generation ?? 0);
    const id = `${Number(e.epoch)}.${g}`;
    if (held.has(id) || !roots.get(g)?.has(rootOf(e)) || !/^[0-9a-f]{64}$/i.test(String(e.key ?? ''))) continue;
    held.add(id);
    const { read: _read, ...day } = e;
    added.push(day);
  }
  const epochs = added.length === 0 ? current.epochs : [...(current.epochs ?? []), ...added]
    .sort((a, b) => (Number(a.epoch) - Number(b.epoch)) || (Number(a.generation ?? 0) - Number(b.generation ?? 0)));
  const rosterKeys = { ...(current.rosterKeys ?? {}) };
  for (const [g, key] of Object.entries(legacy.rosterKeys ?? {})) {
    if (!(g in rosterKeys) && roots.has(Number(g)) && /^[0-9a-f]{64}$/i.test(String(key ?? ''))) rosterKeys[g] = key;
  }
  const seqHighWater = { ...(current.seqHighWater ?? {}) };
  for (const [lane, seq] of Object.entries(legacy.seqHighWater ?? {})) {
    if (Number.isFinite(Number(seq)) && Number(seq) > Number(seqHighWater[lane] ?? 0)) seqHighWater[lane] = Number(seq);
  }
  const invites = [...(current.pendingInvites ?? [])];
  for (const invite of legacy.pendingInvites ?? []) {
    if (invites.some((kept) => (invite.wallet && kept.wallet === invite.wallet) || (invite.keyId && kept.keyId === invite.keyId))) continue;
    invites.push({ ...invite });
  }
  const pendingInvites = invites.sort((a, b) => Number(a.at ?? 0) - Number(b.at ?? 0)).slice(-GROUP_PENDING_INVITES_MAX);
  return { ...current, epochs, rosterKeys, seqHighWater, pendingInvites };
}

export function serializeGroupRecord(record) {
  return {
    v: 1,
    sg: GROUP_RECORD_SHARD_GENERATION,
    groupId: hex(record.groupId),
    name: record.name,
    avatar: record.avatar ? { ...record.avatar } : null,
    self: record.self ? hex(record.self) : null,
    admins: record.admins.map(hex),
    owner: record.owner ? hex(record.owner) : null,
    members: record.members.map((m) => ({
      groupKey: memoHex(m.groupKey),
      wallet: m.wallet ?? null,
      keyId: m.keyId ?? null,
      name: m.name ?? null,
      x: m.x25519PublicKey ? memoHex(m.x25519PublicKey) : null,
      k: m.mlKem768PublicKey ? memoHex(m.mlKem768PublicKey) : null,
      ...(typeof m.p === 'string' && PIN.test(m.p) ? { p: m.p } : {}),
    })),
    epochs: record.epochs.map((e) => ({
      epoch: e.epoch, generation: e.generation, key: hex(e.key),
      ...(e.read === true ? { read: true } : {}),
      ...(e.open === true ? { open: true } : {}),
      ...(e.speculative === true ? { speculative: true } : {}),
      ...(Array.isArray(e.stamp) ? { stamp: e.stamp.map((v) => (typeof v === 'number' ? v : String(v))) } : {}),
      ...(typeof e.root === 'string' && /^[0-9a-f]{64}$/.test(e.root) ? { root: e.root } : {}),
    })),
    rosterKeys: Object.fromEntries(Object.entries(record.rosterKeys ?? {}).map(([g, k]) => [g, hex(k)])),
    snapshot: record.snapshot ? { ...record.snapshot, admin: hex(record.snapshot.admin) } : null,
    ...(Array.isArray(record.logCut) ? { logCut: record.logCut } : {}),
    snapshotApplied: record.snapshotApplied !== false,
    admitsSinceSnapshot: Number(record.admitsSinceSnapshot ?? 0),
    rosterCursor: record.rosterCursor ?? null,
    seqHighWater: { ...record.seqHighWater },
    seenSeq: { ...record.seenSeq },
    pendingInvites: (record.pendingInvites ?? []).map((invite) => ({ ...invite })),
    leftAt: record.leftAt ?? null,
    leftUnsettled: record.leftUnsettled === true,
    ...(record.leftHere === true ? { leftHere: true } : {}),
    ...(leaveSentIn(record.leaveSent) ? { leaveSent: leaveSentIn(record.leaveSent) } : {}),
    ...(invitedByIn(record.invitedBy) ? { invitedBy: invitedByIn(record.invitedBy) } : {}),
    ...(invitedFromIn(record.invitedFrom) ? { invitedFrom: invitedFromIn(record.invitedFrom) } : {}),
    ...(record.letIn === true ? { letIn: true } : {}),
    ...(Number.isSafeInteger(Number(record.cardAt)) && Number(record.cardAt) > 0 ? { cardAt: Number(record.cardAt) } : {}),
    ...(baseSeatedIn(record.baseSeated) ? { baseSeated: baseSeatedIn(record.baseSeated) } : {}),
    ...(cardRefusedIn(record.cardRefused).length > 0 ? { cardRefused: cardRefusedIn(record.cardRefused) } : {}),
    baseRows: Array.isArray(record.baseRows) ? record.baseRows.map(String).slice(-GROUP_CONTROL_LOG_MAX) : [],
    baseTop: Array.isArray(record.baseTop) ? record.baseTop : null,
    goneAt: groupRemovalsIn(record.goneAt ?? {}),
    rekeyKeys: rekeyKeysIn(record.rekeyKeys),
    keyChangeRefused: keyChangeRefusedIn(record.keyChangeRefused),
    formerPairs: formerPairsIn(record.formerPairs),
    heardRemovals: heardRemovalsIn(record.heardRemovals),
    ...(ownerBaseIn(record.ownerBase) ? { ownerBase: ownerBaseIn(record.ownerBase) } : {}),
    ...(record.agreedBase?.admin instanceof Uint8Array ? { agreedBase: { ...record.agreedBase, admin: hex(record.agreedBase.admin) } } : {}),
    ...(ownerBaseIn(record.ownerBasePrev) ? { ownerBasePrev: ownerBaseIn(record.ownerBasePrev) } : {}),
    ...(seatedAtIn(record.seatedAt) ? { seatedAt: seatedAtIn(record.seatedAt) } : {}),
    ...(Number.isSafeInteger(Number(record.admittedAsk)) && Number(record.admittedAsk) > 0 ? { admittedAsk: Number(record.admittedAsk) } : {}),
    ...(Number(record.adminsChangedAt) > 0 ? { adminsChangedAt: Number(record.adminsChangedAt) } : {}),
    ...(adminSinceIn(record.adminSince) ? { adminSince: adminSinceIn(record.adminSince) } : {}),
    ...(closedAtIn(record.closedAt) ? { closedAt: closedAtIn(record.closedAt) } : {}),
    ...(withdrawnAtIn(record.withdrawnAt) ? { withdrawnAt: withdrawnAtIn(record.withdrawnAt) } : {}),
    ...(Array.isArray(record.baseAt) && record.baseAt.length === 4 ? { baseAt: [...record.baseAt] } : {}),
    ...(baseAsOfIn(record.baseAsOf) ? { baseAsOf: baseAsOfIn(record.baseAsOf) } : {}),
    ...(Number.isSafeInteger(record.baseGeneration) && record.baseGeneration >= 0 ? { baseGeneration: record.baseGeneration } : {}),
    ...(seatSeenIn(record.seatSeen) ? { seatSeen: seatSeenIn(record.seatSeen) } : {}),
    ...(ownerSealIn(record.ownerSeal) ? { ownerSeal: ownerSealIn(record.ownerSeal) } : {}),
    ...(groupRootIn(record.root) ? { root: groupRootIn(record.root) } : {}),
    ...(record.rosterUnread === true ? { rosterUnread: true } : {}),
    ...(record.awaitingBase === true ? { awaitingBase: true } : {}),
    ...(record.rosterOwed === true ? { rosterOwed: true } : {}),
    leaving: leavingIn(record.leaving),
    admittedHere: hexListIn(record.admittedHere, 256),
    seatNotMine: keyChangeRefusedIn(record.seatNotMine),
    recut: hexListIn(record.recut),
    ...(lostRetryIn(record.lostRetry).length > 0 ? { lostRetry: lostRetryIn(record.lostRetry) } : {}),
    ...(remadeAtIn(record.remadeAt) ? { remadeAt: remadeAtIn(record.remadeAt) } : {}),
    recutDone: hexListIn(record.recutDone),
    recutTries: recutTriesIn(record.recutTries),
    keyLeftOut: keyChangeRefusedIn(record.keyLeftOut),
    controlRows: controlRowsIn(record.controlRows),
    controlKeys: record.controlKeys ?? {},
    base: record.base && typeof record.base === 'object' ? record.base : null,
    leavesToAck: (record.leavesToAck ?? []).slice(-GROUP_LEAVES_TO_ACK_MAX),
    previousRoster: record.previousRoster ?? null,
    openedAt: Number(record.openedAt ?? 0),
    memberSince: Number(record.memberSince ?? 0),
    muted: (record.muted ?? []).map(hex),
    hidden: groupHiddenIn(record.hidden),
    removedAt: record.removedAt ?? null,
    entryFee: groupEntryFeeIn(record.entryFee),
    removals: groupRemovalsIn(record.removals),
    controlLog: (record.controlLog ?? []).map((e) => ({ ...e })),
    pendingControl: (record.pendingControl ?? []).map((e) => ({ ...e })),
    rosterSeen: { ...(record.rosterSeen ?? {}) },
    generationLost: (record.generationLost ?? []).map((g) => ({ generation: g.generation, key: hex(g.key) })),
    lastControlFailure: record.lastControlFailure ? { ...record.lastControlFailure } : null,
    accessOwed: groupAccessOwedIn(record.accessOwed),
  };
}

export function parseGroupRecord(stored) {
  let parsed = parseGroupRecordOnly(stored);
  return stored && typeof stored === 'object' && stored.leaving === undefined ? reseatLeaversFromLog(parsed) : parsed;
}

function parseGroupRecordOnly(stored) {
  if (Number(stored?.v) !== 1) throw new RangeError(`unsupported group record version ${stored?.v}`);
  const rewind = unstampedPastBoundary(stored);
  return {
    groupId: unhex(stored.groupId),
    name: stored.name ?? null,
    avatar: stored.avatar ? { ...stored.avatar } : null,
    self: stored.self ? unhex(stored.self) : null,
    admins: (stored.admins ?? []).map(unhex),
    owner: stored.owner ? unhex(stored.owner) : null,
    members: (stored.members ?? []).map((m) => ({
      groupKey: unhex(m.groupKey),
      wallet: m.wallet ?? null,
      keyId: m.keyId ?? null,
      name: m.name ?? null,
      x25519PublicKey: m.x ? unhex(m.x) : null,
      mlKem768PublicKey: m.k ? unhex(m.k) : null,
      ...(typeof m.p === 'string' && PIN.test(m.p) ? { p: m.p } : {}),
    })),
    epochs: (stored.epochs ?? []).map((e) => ({
      epoch: Number(e.epoch), generation: Number(e.generation), key: unhex(e.key),
      ...(e.read === true && !(rewind && Number(e.epoch) >= CUTOVER_EPOCH) ? { read: true } : {}),
      ...(e.open === true ? { open: true } : {}),
      ...(e.speculative === true ? { speculative: true } : {}),
      ...(Array.isArray(e.stamp) ? { stamp: [...e.stamp] } : {}),
      ...(typeof e.root === 'string' && /^[0-9a-f]{64}$/.test(e.root) ? { root: e.root } : {}),
    })),
    rosterKeys: Object.fromEntries(Object.entries(stored.rosterKeys ?? {}).map(([g, k]) => [g, unhex(k)])),
    ...(Array.isArray(stored.logCut) && stored.logCut.length <= 8 && stored.logCut.every((x) => typeof x === 'number' || typeof x === 'string') ? { logCut: stored.logCut } : {}),
    snapshot: stored.snapshot
      ? {
        epoch: Number(stored.snapshot.epoch), generation: Number(stored.snapshot.generation), admin: unhex(stored.snapshot.admin),
        seq: Number(stored.snapshot.seq), parts: Number(stored.snapshot.parts), at: Number(stored.snapshot.at ?? 0), ...(stored.snapshot.sealed === true ? { sealed: true } : {}),
        ...(stored.snapshot.kc === true ? { kc: true } : {}),
        ...(readsIn(stored.snapshot.reads, stored.snapshot.generation) ? { reads: readsIn(stored.snapshot.reads, stored.snapshot.generation) } : {}),
      }
      : null,
    snapshotApplied: stored.snapshotApplied !== false,
    admitsSinceSnapshot: Number(stored.admitsSinceSnapshot ?? 0),
    rosterCursor: stored.rosterCursor === undefined || stored.rosterCursor === null ? null
      : (rewind ? Math.min(Number(stored.rosterCursor), CUTOVER_EPOCH) : Number(stored.rosterCursor)),
    seqHighWater: { ...(stored.seqHighWater ?? {}) },
    seenSeq: { ...(stored.seenSeq ?? {}) },
    pendingInvites: (stored.pendingInvites ?? []).map((invite) => ({ ...invite })),
    candidates: (stored.candidates ?? []).map(parseGroupCandidate),
    leftAt: stored.leftAt ?? null,
    leftUnsettled: stored.leftUnsettled === true,
    ...(stored.leftHere === true ? { leftHere: true } : {}),
    ...(leaveSentIn(stored.leaveSent) ? { leaveSent: leaveSentIn(stored.leaveSent) } : {}),
    ...(invitedByIn(stored.invitedBy) ? { invitedBy: invitedByIn(stored.invitedBy) } : {}),
    ...(invitedFromIn(stored.invitedFrom) ? { invitedFrom: invitedFromIn(stored.invitedFrom) } : {}),
    ...(stored.letIn === true ? { letIn: true } : {}),
    ...(Number.isSafeInteger(Number(stored.cardAt)) && Number(stored.cardAt) > 0 ? { cardAt: Number(stored.cardAt) } : {}),
    ...(baseSeatedIn(stored.baseSeated) ? { baseSeated: baseSeatedIn(stored.baseSeated) } : {}),
    ...(cardRefusedIn(stored.cardRefused).length > 0 ? { cardRefused: cardRefusedIn(stored.cardRefused) } : {}),
    baseRows: Array.isArray(stored.baseRows) ? stored.baseRows.map(String).slice(-GROUP_CONTROL_LOG_MAX) : [],
    ...(Array.isArray(stored.baseTop) && stored.baseTop.length === 5 ? { baseTop: stored.baseTop } : {}),
    goneAt: groupRemovalsIn(stored.goneAt ?? {}),
    rekeyKeys: rekeyKeysIn(stored.rekeyKeys),
    keyChangeRefused: keyChangeRefusedIn(stored.keyChangeRefused),
    formerPairs: formerPairsIn(stored.formerPairs),
    heardRemovals: heardRemovalsIn(stored.heardRemovals),
    ...(ownerBaseIn(stored.ownerBase) ? { ownerBase: ownerBaseIn(stored.ownerBase) } : {}),
    ...(stored.agreedBase && /^[0-9a-f]{64}$/.test(String(stored.agreedBase.admin)) ? { agreedBase: {
      epoch: Number(stored.agreedBase.epoch), generation: Number(stored.agreedBase.generation), admin: unhex(String(stored.agreedBase.admin)),
      seq: Number(stored.agreedBase.seq), parts: Math.max(1, Number(stored.agreedBase.parts ?? 1)), at: Number(stored.agreedBase.at ?? 0),
      ...(readsIn(stored.agreedBase.reads, stored.agreedBase.generation) ? { reads: readsIn(stored.agreedBase.reads, stored.agreedBase.generation) } : {}) } } : {}),
    ...(ownerBaseIn(stored.ownerBasePrev) ? { ownerBasePrev: ownerBaseIn(stored.ownerBasePrev) } : {}),
    ...(seatedAtIn(stored.seatedAt) ? { seatedAt: seatedAtIn(stored.seatedAt) } : {}),
    ...(Number.isSafeInteger(Number(stored.admittedAsk)) && Number(stored.admittedAsk) > 0 ? { admittedAsk: Number(stored.admittedAsk) } : {}),
    ...(Number(stored.adminsChangedAt) > 0 ? { adminsChangedAt: Number(stored.adminsChangedAt) } : {}),
    ...(adminSinceIn(stored.adminSince) ? { adminSince: adminSinceIn(stored.adminSince) } : {}),
    ...(closedAtIn(stored.closedAt) ? { closedAt: closedAtIn(stored.closedAt) } : {}),
    ...(withdrawnAtIn(stored.withdrawnAt) ? { withdrawnAt: withdrawnAtIn(stored.withdrawnAt) } : {}),
    ...(Array.isArray(stored.baseAt) && stored.baseAt.length === 4 ? { baseAt: [Number(stored.baseAt[0]), Number(stored.baseAt[1]), String(stored.baseAt[2]), Number(stored.baseAt[3])] } : {}),
    ...(baseAsOfIn(stored.baseAsOf) ? { baseAsOf: baseAsOfIn(stored.baseAsOf) } : {}),
    ...(Number.isSafeInteger(stored.baseGeneration) && stored.baseGeneration >= 0 ? { baseGeneration: stored.baseGeneration } : {}),
    ...(seatSeenIn(stored.seatSeen) ? { seatSeen: seatSeenIn(stored.seatSeen) } : {}),
    ...(ownerSealIn(stored.ownerSeal) ? { ownerSeal: ownerSealIn(stored.ownerSeal) } : {}),
    ...(groupRootIn(stored.root) ? { root: groupRootIn(stored.root) } : {}),
    ...(stored.rosterUnread === true ? { rosterUnread: true } : {}),
    ...(stored.awaitingBase === true ? { awaitingBase: true } : {}),
    ...(stored.rosterOwed === true ? { rosterOwed: true } : {}),
    leaving: leavingIn(stored.leaving),
    admittedHere: hexListIn(stored.admittedHere, 256),
    seatNotMine: keyChangeRefusedIn(stored.seatNotMine),
    recut: hexListIn(stored.recut),
    ...(lostRetryIn(stored.lostRetry).length > 0 ? { lostRetry: lostRetryIn(stored.lostRetry) } : {}),
    ...(remadeAtIn(stored.remadeAt) ? { remadeAt: remadeAtIn(stored.remadeAt) } : {}),
    recutDone: hexListIn(stored.recutDone),
    recutTries: recutTriesIn(stored.recutTries),
    keyLeftOut: keyChangeRefusedIn(stored.keyLeftOut),
    controlRows: controlRowsIn(stored.controlRows),
    controlKeys: stored.controlKeys && typeof stored.controlKeys === 'object' ? stored.controlKeys : {},
    ...(stored.base && typeof stored.base === 'object' ? { base: stored.base } : {}),
    leavesToAck: (Array.isArray(stored.leavesToAck) ? stored.leavesToAck : []).map((k) => String(k).toLowerCase()).filter((k) => /^[0-9a-f]{64}$/.test(k)).slice(-GROUP_LEAVES_TO_ACK_MAX),
    previousRoster: previousRosterIn(stored.previousRoster),
    openedAt: Number(stored.openedAt ?? 0),
    memberSince: Number(stored.memberSince ?? 0),
    muted: (stored.muted ?? []).map(unhexSafe).filter(Boolean),
    hidden: groupHiddenIn(stored.hidden),
    removedAt: stored.removedAt ?? null,
    entryFee: groupEntryFeeIn(stored.entryFee),
    removals: groupRemovalsIn(stored.removals),
    controlLog: (stored.controlLog ?? []).map((e) => ({ ...e })),
    pendingControl: (stored.pendingControl ?? []).map((e) => ({ ...e })),
    rosterSeen: { ...(stored.rosterSeen ?? {}) },
    generationLost: (stored.generationLost ?? []).map((g) => ({ generation: Number(g.generation), key: unhex(g.key) })),
    lastControlFailure: stored.lastControlFailure ? { ...stored.lastControlFailure } : null,
    accessOwed: groupAccessOwedIn(stored.accessOwed),
  };
}

export const GROUPS_RECOVERY_VERSION = 1;

export const GROUPS_RECOVERY_REFRESH_DAYS = 300;
const BACKUP_POINTER_LIVE_DAYS = 359;
const AGREED_READS_MAX = 16;

export function groupRecoveryEntry(record) {
  if (!record || record.leftAt) return null;
  if (typeof record.invitedBy === 'string' && record.letIn !== true) return null;
  const shown = (record.epochs ?? []).filter((e) => e.speculative !== true);
  const headGeneration = shown.reduce((top, e) => Math.max(top, Number(e.generation)), -1);
  const oldest = (headGeneration >= 0 ? shown.filter((e) => Number(e.generation) === headGeneration) : [])
    .sort((a, b) => Number(a.epoch) - Number(b.epoch))[0] ?? (record.epochs ?? [])[0];
  const snapshotInFlight = Boolean(record.snapshot) && (record.pendingControl ?? []).some((p) => Number(p.kind) === GROUP_KIND.ROSTER
    && Number(p.epoch) === Number(record.snapshot.epoch) && Number(p.seq) === Number(record.snapshot.seq)
    && Number(p.generation ?? record.snapshot.generation) === Number(record.snapshot.generation));
  if (!oldest?.key || !record.groupId) return null;
  const rooted = Boolean(groupRootKeys(record));
  const admin = rooted ? null : groupOwnerKey(record) ?? (record.admins ?? [])[0] ?? record.self ?? null;
  const rosterKey = record.rosterKeys?.[String(oldest.generation)] ?? null;
  const reachDay = Number(oldest.epoch) - GROUPS_RECOVERY_REFRESH_DAYS;
  const log = record.controlLog ?? [];
  const readTo = Number.isFinite(Number(record.rosterCursor)) ? Number(record.rosterCursor) - 1 : -Infinity;
  const calmTo = (p) => {
    if (Array.isArray(record.logCut) && !(Number(record.logCut[0]) < Number(p.epoch) * GROUP_EPOCH_SECONDS)) return Number(p.epoch);
    const after = log.filter((e) => Array.isArray(e?.stamp) && Number(e.generation ?? 0) === Number(oldest.generation) && Number(e.stamp[0]) >= Number(p.epoch) * GROUP_EPOCH_SECONDS
      && !(String(e.sender ?? '').toLowerCase() === hex(p.admin) && Number(e.epoch) === Number(p.epoch) && Number(e.seq) === Number(p.seq)));
    const found = after.length > 0 ? Math.max(Number(p.epoch), Math.min(...after.map((e) => Math.floor(Number(e.stamp[0]) / GROUP_EPOCH_SECONDS)))) : Number(oldest.epoch);
    return Math.max(Number(p.epoch), Math.min(found, readTo));
  };
  const withinReach = (p) => Number(p.epoch) >= reachDay || calmTo(p) >= reachDay;
  const calmMark = (p) => { const c = calmTo(p); return c > Number(p.epoch) ? { c } : {}; };
  const agreed = record.agreedBase?.admin instanceof Uint8Array && Number(record.agreedBase.generation) === Number(oldest.generation) && withinReach(record.agreedBase)
    && record.agreedBase.reads && typeof record.agreedBase.reads === 'object' ? record.agreedBase : null;
  const ownersPointer = record.snapshot && !snapshotInFlight && record.snapshot.kc !== true && record.snapshot.admin instanceof Uint8Array && Number(record.snapshot.generation) === Number(oldest.generation)
    && withinReach(record.snapshot)
    ? { e: Number(record.snapshot.epoch), q: Number(record.snapshot.seq), p: Math.max(1, Number(record.snapshot.parts ?? 1)), a: hex(record.snapshot.admin), ...calmMark(record.snapshot),
      ...(record.snapshot.reads && typeof record.snapshot.reads === 'object' ? { v: Object.fromEntries(Object.entries(record.snapshot.reads).map(([lane, at]) => [String(lane), at ? [Number(at.epoch), Number(at.seq)] : 0])) } : {}) }
    : null;
  const ownersBase = !ownersPointer ? ownerBaseIn(record.ownerBase) : null;
  const ownersBaseHolds = ownersBase && hex(groupRosterKeyFor(record, ownersBase.generation) ?? new Uint8Array()) === ownersBase.rosterKey
    && !(record.pendingControl ?? []).some((p) => Number(p.kind) === GROUP_KIND.ROSTER && Number(p.generation) === ownersBase.generation && Number(p.epoch) === ownersBase.epoch && Number(p.seq) === ownersBase.seq)
    && ownersBase.generation < Number(oldest.generation) && Number(oldest.epoch) - ownersBase.epoch <= GROUPS_RECOVERY_REFRESH_DAYS;
  const pointer = ownersPointer ?? (!ownersBaseHolds && agreed ? { e: Number(agreed.epoch), q: Number(agreed.seq), p: Math.max(1, Number(agreed.parts ?? 1)), a: hex(agreed.admin), ...calmMark(agreed),
    v: Object.fromEntries(Object.entries(agreed.reads).map(([lane, at]) => [String(lane), at ? [Number(at.epoch), Number(at.seq)] : 0])) } : null);
  const base = !pointer ? ownerBaseIn(record.ownerBase) : null;
  const baseHolds = base && hex(groupRosterKeyFor(record, base.generation) ?? new Uint8Array()) === base.rosterKey
    && !(record.pendingControl ?? []).some((p) => Number(p.kind) === GROUP_KIND.ROSTER && Number(p.generation) === base.generation && Number(p.epoch) === base.epoch && Number(p.seq) === base.seq);
  if (base && baseHolds && base.generation < Number(oldest.generation) && Number(oldest.epoch) - base.epoch <= GROUPS_RECOVERY_REFRESH_DAYS) {
    return {
      g: hex(record.groupId),
      k: base.key,
      e: base.dayEpoch,
      n: base.generation,
      ...(record.name ? { t: String(record.name) } : {}),
      ...(admin ? { a: hex(admin) } : {}),
      r: base.rosterKey,
      ...(Number(record.memberSince || record.openedAt || 0) > 0 ? { j: Number(record.memberSince || record.openedAt) } : {}),
      s: { e: base.epoch, q: base.seq, p: base.parts, a: base.admin },
      ...rootOfEntry(record, base.generation),
      ...(Number(oldest.epoch) - base.epoch > GROUPS_RECOVERY_REFRESH_DAYS - 120
        ? { h: { k: hex(oldest.key), e: Number(oldest.epoch), n: Number(oldest.generation), ...(rosterKey instanceof Uint8Array ? { r: hex(rosterKey) } : {}), ...restoreAnchors(record), ...rootOfEntry(record) } } : {}),
    };
  }
  return {
    g: hex(record.groupId),
    k: hex(oldest.key),
    e: Number(oldest.epoch),
    n: Number(oldest.generation),
    ...(record.name ? { t: String(record.name) } : {}),
    ...(admin ? { a: hex(admin) } : {}),
    ...(pointer ? (({ m, ma }) => ({ ...(m ? { m } : {}), ...(ma ? { ma } : {}) }))(restoreAnchors(record)) : restoreAnchors(record)),
    ...(rosterKey instanceof Uint8Array ? { r: hex(rosterKey) } : {}),
    ...(Number(record.memberSince || record.openedAt || 0) > 0 ? { j: Number(record.memberSince || record.openedAt) } : {}),
    ...(pointer ? { s: pointer } : {}),
    ...rootOfEntry(record),
  };
}
function rootOfEntry(record, upTo = null) {
  const root = groupRootIn(record.root);
  if (!root) return {};
  if (upTo === null) return { ro: root };
  const cut = root.l.findIndex((link) => typeof link[2] === 'string' && Number(link[2].split('.')[0]) > Number(upTo));
  return { ro: cut < 0 ? root : { ...root, l: root.l.slice(0, cut) } };
}

function restoreAnchors(record) {
  const owner = groupOwnerKey(record);
  const seat = owner ? groupMember(record, owner) : null;
  const pin = seat ? memberPin(seat) : null;
  const admins = (record.admins ?? []).map(hex).sort().slice(0, 32);
  return {
    ...(owner ? { o: hex(owner) } : {}),
    ...(admins.length > 0 ? { m: admins, ...(Number(record.adminsChangedAt) > 0 ? { ma: Number(record.adminsChangedAt) } : {}) } : {}),
    ...(record.entryFee !== undefined && record.entryFee !== null ? { f: String(record.entryFee) } : {}),
    ...((() => { const wallet = groupOwnerWallet(record); return typeof wallet === 'string' && wallet.length > 0 && wallet.length <= 128 ? { w: wallet } : {}; })()),
    ...(owner && record.ownerSeal?.o === hex(owner) && /^[0-9a-f]{128}$/.test(String(record.ownerSeal.s ?? '')) ? { os: { w: record.ownerSeal.w, s: record.ownerSeal.s } } : {}),
    ...(pin ? { op: pin } : {}),
  };
}

function groupOwnerBaseOf(record, row) {
  const generation = Number(row.generation ?? 0);
  const rosterKey = groupRosterKeyFor(record, generation);
  const day = (record.epochs ?? []).filter((e) => Number(e.generation) === generation && e.key instanceof Uint8Array)
    .sort((x, y) => Number(x.epoch) - Number(y.epoch))[0];
  if (!(rosterKey instanceof Uint8Array) || !day) return {};
  return {
    ownerBase: {
      generation, epoch: Number(row.epoch), seq: Number(row.seq ?? 0), parts: Math.max(1, Number(row.parts ?? 1)), admin: hex(row.senderGroupKey),
      dayEpoch: Number(day.epoch), key: hex(day.key), rosterKey: hex(rosterKey),
    },
  };
}

function namedOwnerBase(record, row) {
  const named = groupOwnerBaseOf(record, row);
  const held = ownerBaseIn(record.ownerBase);
  if (!named.ownerBase || !held) return named;
  const same = held.admin === named.ownerBase.admin && held.generation === named.ownerBase.generation && held.epoch === named.ownerBase.epoch && held.seq === named.ownerBase.seq;
  return same ? named : { ...named, ownerBasePrev: held };
}

export function isPublicGroupRecoveryEntry(entry) {
  return Boolean(entry) && entry.k === undefined && /^[0-9a-f]{64}$/i.test(String(entry.f ?? ''));
}

export function publicGroupRecoveryEntry(record) {
  if (!record || record.kind !== 'public' || record.leftAt) return null;
  if (!(record.groupId instanceof Uint8Array) || !(record.founder instanceof Uint8Array) || record.founder.length !== 32) return null;
  const era = record.foundedEra === null || record.foundedEra === undefined ? null : Number(record.foundedEra);
  return {
    g: hex(record.groupId),
    f: hex(record.founder),
    ...(Number.isInteger(era) && era >= 0 ? { r: era } : {}),
    ...(record.name ? { t: String(record.name) } : {}),
  };
}

export function groupsRecoveryBytes(entries) {
  const list = (entries ?? []).filter(Boolean);
  const pointers = list.filter(isPublicGroupRecoveryEntry);
  return new TextEncoder().encode(JSON.stringify({
    v: GROUPS_RECOVERY_VERSION,
    groups: list.filter((entry) => !isPublicGroupRecoveryEntry(entry)),
    ...(pointers.length > 0 ? { public: pointers } : {}),
  }));
}

export function groupsRecoveryEntries(records, publicRecords = []) {
  return [...(records ?? []).map(groupRecoveryEntry), ...(publicRecords ?? []).map(publicGroupRecoveryEntry)].filter(Boolean);
}

export function serializeGroupsRecovery(records) {
  return groupsRecoveryBytes(groupsRecoveryEntries(records));
}

export function parseGroupsRecovery(bytes) {
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes ?? [])));
    if (Number(value?.v) !== GROUPS_RECOVERY_VERSION || !Array.isArray(value.groups)) return [];
    const id = (entry) => /^[0-9a-f]{64}$/i.test(String(entry?.g ?? ""));
    const privateEntries = value.groups.filter((entry) => id(entry)
      && /^[0-9a-f]{64}$/i.test(String(entry?.k ?? ""))
      && Number.isInteger(Number(entry?.e)) && Number.isInteger(Number(entry?.n)));
    const publicEntries = (Array.isArray(value.public) ? value.public : []).filter((entry) => id(entry)
      && isPublicGroupRecoveryEntry(entry)
      && (entry.r === undefined || entry.r === null || (Number.isInteger(Number(entry.r)) && Number(entry.r) >= 0)));
    return [...privateEntries, ...publicEntries];
  } catch {
    return [];
  }
}

export function keepStoredRosterKeys(entries, storedEntries) {
  const stored = new Map((storedEntries ?? []).filter((entry) => entry && !isPublicGroupRecoveryEntry(entry))
    .map((entry) => [String(entry.g).toLowerCase(), entry]));
  return (entries ?? []).map((entry) => {
    if (!entry || isPublicGroupRecoveryEntry(entry) || entry.r) return entry;
    const kept = stored.get(String(entry.g).toLowerCase());
    return kept?.r ? kept : entry;
  });
}

export function keepStoredPointers(entries, stored, today = null) {
  const held = new Map((stored ?? []).filter((entry) => entry && !isPublicGroupRecoveryEntry(entry)).map((entry) => [String(entry.g).toLowerCase(), entry]));
  return (entries ?? []).map((x) => {
    const keep = x && !isPublicGroupRecoveryEntry(x) ? held.get(String(x.g).toLowerCase()) : null;
    if (!x || x.s || !keep?.s || Number(keep.n) !== Number(x.n) || String(keep.r ?? '') !== String(x.r ?? '')) return x;
    if (Number.isFinite(Number(today)) && today !== null && Number(today) - Number(keep.s.c ?? keep.s.e) > BACKUP_POINTER_LIVE_DAYS) return x;
    const { o, m, ma, f, w, os, op, st, ...bare } = x;
    const anchors = Object.fromEntries(Object.entries({ o, m, ma, f, w, os, op }).filter(([, v]) => v !== undefined));
    return { ...bare, s: keep.s, h: { k: x.k, e: x.e, n: x.n, ...(x.r ? { r: x.r } : {}), ...anchors, ...(x.ro ? { ro: x.ro } : {}) } };
  });
}
export function keepEarlierGenerations(entries, storedEntries, records, todayEpoch) {
  const stored = new Map((storedEntries ?? []).filter((entry) => entry && !isPublicGroupRecoveryEntry(entry))
    .map((entry) => [String(entry.g).toLowerCase(), entry]));
  const held = new Map((records ?? []).filter((record) => record?.groupId instanceof Uint8Array).map((record) => [hex(record.groupId), record]));
  return (entries ?? []).map((entry) => {
    if (!entry || isPublicGroupRecoveryEntry(entry)) return entry;
    const kept = stored.get(String(entry.g).toLowerCase());
    if (entry.s && kept?.s && kept?.r && Number(kept.n) > Number(entry.n) && Number.isFinite(Number(todayEpoch)) && Number(todayEpoch) - Number(kept.e) <= GROUPS_RECOVERY_REFRESH_DAYS) {
      const record = held.get(String(entry.g).toLowerCase());
      const rosterKey = record ? groupRosterKeyFor(record, Number(kept.n)) : null;
      if (rosterKey && hex(rosterKey) === String(kept.r).toLowerCase()) return kept;
    }
    if (entry.s) return entry;
    if (!kept?.r || !(Number(kept.n) < Number(entry.n))) return entry;
    if (!Number.isFinite(Number(todayEpoch)) || Number(todayEpoch) - Number(kept.e) > GROUPS_RECOVERY_REFRESH_DAYS) return entry;
    const record = held.get(String(entry.g).toLowerCase());
    const rosterKey = record ? groupRosterKeyFor(record, Number(kept.n)) : null;
    if (!(rosterKey && hex(rosterKey) === String(kept.r).toLowerCase())) return entry;
    if (kept.s) { const { o, w, op, st, f, ...bare } = kept; return bare; }
    const { o, m, w, op, st, f, ...rest } = kept;
    return { ...rest, ...restoreAnchors(record) };
  });
}

export function groupsRecoverySecret(entry) {
  return {
    groupId: String(entry.g),
    key: String(entry.k),
    epoch: Number(entry.e),
    generation: Number(entry.n),
    name: entry.t ?? null,
    inviter: entry.a ?? chainHeadOf(entry.ro),
    rosterKey: entry.r ?? null,
    snapshot: entry.s && /^[0-9a-f]{64}$/i.test(String(entry.s.a ?? '')) ? {
      epoch: Number(entry.s.e), generation: Number(entry.n), admin: String(entry.s.a).toLowerCase(), seq: Number(entry.s.q), parts: Math.max(1, Number(entry.s.p ?? 1)),
      ...(readsIn(entry.s.v, entry.n) ? { reads: readsIn(entry.s.v, entry.n) } : {}),
      ...(Number.isSafeInteger(Number(entry.s.c)) && Number(entry.s.c) > Number(entry.s.e) ? { calm: Number(entry.s.c) } : {}),
    } : null,
    joined: Number.isFinite(Number(entry.j)) && Number(entry.j) > 0 ? Number(entry.j) : null,
    owner: /^[0-9a-f]{64}$/i.test(String(entry.o ?? '')) ? String(entry.o).toLowerCase() : null,
    ownerWallet: typeof entry.w === 'string' && entry.w.length > 0 && entry.w.length <= 128 ? entry.w : null,
    ...(entry.os && typeof entry.os.w === 'string' && entry.os.w.length <= 128 && /^[0-9a-f]{128}$/.test(String(entry.os.s ?? '')) ? { ownerSeal: { wallet: entry.os.w, signature: unhexSafe(entry.os.s) } } : {}),
    ownerPin: PIN.test(String(entry.op ?? '')) ? String(entry.op) : null,
    entryFee: typeof entry.f === 'string' && /^\d{1,30}$/.test(entry.f) ? entry.f : null,
    head: entry.h && typeof entry.h === 'object' && /^[0-9a-f]{64}$/i.test(String(entry.h.k ?? '')) && Number.isInteger(Number(entry.h.e)) && Number.isInteger(Number(entry.h.n))
      ? groupsRecoverySecret({ g: entry.g, t: entry.t, a: entry.a, j: entry.j, ro: entry.ro, ...entry.h }) : null,
    admins: Array.isArray(entry.m) ? entry.m.slice(0, 32).map((a) => String(a).toLowerCase()).filter((a) => /^[0-9a-f]{64}$/.test(a)) : [],
    root: groupRootIn(entry.ro),
    fromBackup: true,
  };
}

function chainHeadOf(wire) {
  const root = groupRootIn(wire);
  return root ? (root.l.length > 0 ? root.l[root.l.length - 1][0] : root.f) : null;
}

export function publicGroupRecoveryPointer(entry) {
  return {
    groupId: unhex(String(entry.g)),
    founder: unhex(String(entry.f)),
    foundedEra: entry.r === undefined || entry.r === null ? null : Number(entry.r),
    name: entry.t ?? null,
  };
}

export function groupsRecoveryIsStale(entries, storedEntries, todayEpoch) {
  const now = Number(todayEpoch);
  const mine = (entries ?? []).filter(Boolean);
  const stored = new Map((storedEntries ?? []).map((entry) => [String(entry.g).toLowerCase(), entry]));
  if (mine.length !== stored.size) return true;
  for (const entry of mine) {
    const held = stored.get(entry.g.toLowerCase());
    if (!held) return true;
    if (isPublicGroupRecoveryEntry(entry)) {
      if (!isPublicGroupRecoveryEntry(held) || String(held.f).toLowerCase() !== String(entry.f).toLowerCase()) return true;
      if ((held.r ?? null) !== (entry.r ?? null)) return true;
      continue;
    }
    if (isPublicGroupRecoveryEntry(held)) return true;
    if (Number.isFinite(now) && now - Number(held.e) > GROUPS_RECOVERY_REFRESH_DAYS && Number(entry.e) > Number(held.e)) return true;
    if (String(held.k).toLowerCase() !== entry.k.toLowerCase() && Number(held.n) > Number(entry.n)) return true;
    if (String(held.r ?? '').toLowerCase() !== String(entry.r ?? '').toLowerCase()) return true;
    if (String(held.a ?? '').toLowerCase() !== String(entry.a ?? '').toLowerCase()) return true;
    if (!held.s && entry.s && Number(held.n) === Number(entry.n)) return true;
    if (held.s && entry.s && Number(held.n) === Number(entry.n) && Number.isFinite(now)
      && now - Number(held.s.c ?? held.s.e) > GROUPS_RECOVERY_REFRESH_DAYS && Number(entry.s.c ?? entry.s.e) > Number(held.s.c ?? held.s.e)) return true;
    if (held.s && !entry.s && Number(held.n) === Number(entry.n) && Number.isFinite(now) && now - Number(held.s.c ?? held.s.e) > BACKUP_POINTER_LIVE_DAYS) return true;
    if ((groupRootIn(entry.ro)?.l.length ?? 0) > (groupRootIn(held.ro)?.l.length ?? 0)) return true;
    const sameAdmins = (x, y) => JSON.stringify([...(x ?? [])].map((a) => String(a).toLowerCase()).sort()) === JSON.stringify([...(y ?? [])].map((a) => String(a).toLowerCase()).sort());
    if (entry.o && !held.s && (!held.o || (entry.op && !held.op) || (entry.f && !held.f) || (Number(entry.ma ?? 0) > Number(held.ma ?? 0) && !sameAdmins(entry.m, held.m)))) return true;
    if (entry.h && held.s && (!held.h || (Number(entry.h.ma ?? 0) > Number(held.h.ma ?? 0) && !sameAdmins(entry.h.m, held.h.m)) || (entry.h.f && !held.h.f) || (entry.h.op && !held.h.op))) return true;
  }
  return false;
}
