
import { x25519 } from './vendor/@noble/curves/ed25519.js';
import { ml_kem768 } from './vendor/@noble/post-quantum/ml-kem.js';
import { GROUP_ID_BYTES, GROUP_KEY_BYTES } from './crypto/group-lane.mjs?v=16';
import {
  CAPSULE_PUBLISH_KIND, CONTRACT_CRYPTO_SUITE, PLATHO_BINARY_HEADER0_BYTES_CONV, PLATHO_BINARY_HEADER1_BYTES,
  PLATHO_CAPSULE_USEFUL_SIZE_CLASSES, PLATHO_COMPACT_PAYLOAD_PREFIX_BYTES, PLATHO_COMPACT_SENDER_RECOVERY_BYTES,
  PLATHO_COMPACT_TEXT_BLOCK_BYTES,
} from './crypto/platho-crypto.mjs?v=32';

export const GROUP_NONCE_BYTES = 12;
export const GROUP_TAG_BYTES = 16;
export const GROUP_ENTRY_TAG_BYTES = 8;
export const GROUP_REMOVE_ALSO_MAX = 63;
export const MLKEM768_CIPHERTEXT_BYTES = 1088;

export const GROUP_WIRE_HEADER0_BYTES = PLATHO_BINARY_HEADER0_BYTES_CONV;
export const GROUP_WIRE_HEADER1_BYTES = PLATHO_BINARY_HEADER1_BYTES;
export const GROUP_WIRE_BODY_FLAGS = 1;
export const GROUP_WIRE_BODY_PREFIX_BYTES = 68 + MLKEM768_CIPHERTEXT_BYTES + PLATHO_COMPACT_SENDER_RECOVERY_BYTES;
export const GROUP_WIRE_NONCE_OFFSET = 24;
export const GROUP_PART_MAGIC = 'PGP2';
export const GROUP_PART_HEADER_BYTES = PLATHO_COMPACT_PAYLOAD_PREFIX_BYTES;
export const GROUP_SIZE_CLASSES = PLATHO_CAPSULE_USEFUL_SIZE_CLASSES;
export function groupPartCapacity(sizeClass) {
  return Number(sizeClass) * PLATHO_COMPACT_TEXT_BLOCK_BYTES - PLATHO_COMPACT_SENDER_RECOVERY_BYTES;
}
export const GROUP_PART_MAX_BYTES = groupPartCapacity(GROUP_SIZE_CLASSES[GROUP_SIZE_CLASSES.length - 1] / PLATHO_COMPACT_TEXT_BLOCK_BYTES);
export const GROUP_MAX_PARTS = 64;
export const GROUP_TEXT_MAX_CHARS = 65_536;
export const GROUP_CAPSULE_TTL_SECONDS = 86400;

export const GROUP_AVATAR_MAGIC = 'PGA1';
export const GROUP_AVATAR_HEADER_BYTES = 4 + 1 + 1 + 2 + 2 + 4 + 2;
export const GROUP_AVATAR_FORMAT_WEBP = 1;
export const GROUP_AVATAR_SENDER = new Uint8Array(32);

export const GROUP_REKEY_ENTRY_BYTES = MLKEM768_CIPHERTEXT_BYTES + GROUP_NONCE_BYTES
  + GROUP_KEY_BYTES + GROUP_TAG_BYTES + GROUP_ENTRY_TAG_BYTES;

export const GROUP_KIND = Object.freeze({
  TEXT: 1,
  ROSTER: 3,
  LEAVE: 4,
  REMOVE: 5,
  ADMIN: 6,
  AVATAR: 7,
  ADMIT: 8,
  PROFILE: 9,
  MUTE: 10,
  HIDE: 11,
});
export const GROUP_ROSTER_LANE_KINDS = Object.freeze([GROUP_KIND.ROSTER, GROUP_KIND.ADMIT, GROUP_KIND.PROFILE, GROUP_KIND.REMOVE, GROUP_KIND.ADMIN, GROUP_KIND.MUTE, GROUP_KIND.HIDE]);

export const GROUP_HIDE_EXCERPT_MAX = 80;
const GROUP_ROW_KEY_RE = /^\d{1,9}\.\d{1,9}\.[0-9a-f]{64}\.\d{1,12}$/;
export function isGroupRowKey(value) { return typeof value === 'string' && GROUP_ROW_KEY_RE.test(value); }
export const GROUP_NAME_MAX_BYTES = 96;
export const BIDI_CONTROLS_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
export function groupNameIn(value) {
  if (value === null || value === undefined) return null;
  let out = '';
  let bytes = 0;
  for (const ch of String(value).replace(BIDI_CONTROLS_RE, '')) {
    const cp = ch.codePointAt(0);
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + n > GROUP_NAME_MAX_BYTES) break;
    out += ch;
    bytes += n;
  }
  return out === '' ? null : out;
}

export function groupExcerptIn(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  let out = '';
  let count = 0;
  for (const ch of text) { if (count >= GROUP_HIDE_EXCERPT_MAX) break; out += ch; count += 1; }
  return out;
}
export function groupHiddenIn(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, entry] of Object.entries(value)) {
    if (!isGroupRowKey(key)) continue;
    out[key] = { at: Number(entry?.at ?? 0) || 0, excerpt: groupExcerptIn(entry?.excerpt ?? '') };
  }
  return out;
}
export const GROUP_ENTRY_FEE_MAX = 18446744073709551615n;
export function groupEntryFeeIn(value) {
  if (value === null || value === undefined) return null;
  const text = String(typeof value === 'bigint' ? value : value).trim();
  if (!/^[0-9]{1,20}$/.test(text)) return null;
  const fee = BigInt(text);
  if (fee <= 0n || fee > GROUP_ENTRY_FEE_MAX) return null;
  return fee.toString();
}

export function groupRemovalsIn(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, at] of Object.entries(value)) {
    if (!/^[0-9a-f]{64}$/i.test(String(key))) continue;
    const when = Number(at);
    if (!Number.isFinite(when) || when <= 0) continue;
    out[String(key).toLowerCase()] = Math.floor(when);
  }
  return out;
}
const KIND_VALUES = new Set(Object.values(GROUP_KIND));

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function getSubtle() {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto is required for the group protocol');
  return globalThis.crypto.subtle;
}

function randomBytes(length) {
  const out = new Uint8Array(length);
  if (!globalThis.crypto?.getRandomValues) throw new Error('a CSPRNG is required for the group protocol');
  globalThis.crypto.getRandomValues(out);
  return out;
}

function assertBytes(name, value, length) {
  if (!(value instanceof Uint8Array)) throw new TypeError(`${name} must be a Uint8Array`);
  if (length !== undefined && value.length !== length) {
    throw new RangeError(`${name} must be ${length} bytes, got ${value.length}`);
  }
  return value;
}

function concatBytes(...parts) {
  let total = 0;
  for (const part of parts) total += part.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function u32be(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 0xFFFFFFFF) throw new RangeError(`u32 out of range: ${value}`);
  return new Uint8Array([(n >>> 24) & 0xFF, (n >>> 16) & 0xFF, (n >>> 8) & 0xFF, n & 0xFF]);
}

function readU32be(bytes, offset) {
  return ((bytes[offset] << 24) >>> 0) + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
}

async function hkdf(ikm, salt, info, byteLen) {
  const key = await getSubtle().importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await getSubtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, byteLen * 8);
  return new Uint8Array(bits);
}

async function aesKey(keyBytes, usage) {
  return getSubtle().importKey('raw', assertBytes('key', keyBytes, 32), { name: 'AES-GCM', length: 256 }, false, usage);
}

async function seal(keyBytes, nonce, aad, plaintext) {
  const out = await getSubtle().encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
    await aesKey(keyBytes, ['encrypt']),
    plaintext,
  );
  return new Uint8Array(out);
}

async function open(keyBytes, nonce, aad, ciphertext) {
  const out = await getSubtle().decrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
    await aesKey(keyBytes, ['decrypt']),
    ciphertext,
  );
  return new Uint8Array(out);
}


export function groupSizeClassFor(chunkBytes) {
  for (const useful of GROUP_SIZE_CLASSES) {
    const sizeClass = useful / PLATHO_COMPACT_TEXT_BLOCK_BYTES;
    if (chunkBytes <= groupPartCapacity(sizeClass)) return sizeClass;
  }
  throw new RangeError(`a group part of ${chunkBytes} bytes exceeds the largest capsule (${GROUP_PART_MAX_BYTES})`);
}

export function groupCapsuleWireBytes(sizeClass) {
  return GROUP_WIRE_HEADER0_BYTES + GROUP_WIRE_HEADER1_BYTES + GROUP_WIRE_BODY_PREFIX_BYTES
    + GROUP_PART_HEADER_BYTES + groupPartCapacity(sizeClass) + GROUP_TAG_BYTES;
}

export function groupCapsulePlan(totalBytes) {
  const total = Number(totalBytes);
  if (!Number.isInteger(total) || total < 0) throw new RangeError(`bad payload length ${totalBytes}`);
  const count = Math.max(1, Math.ceil(total / GROUP_PART_MAX_BYTES));
  if (count > GROUP_MAX_PARTS) throw new RangeError(`a payload of ${total} bytes needs ${count} parts, over ${GROUP_MAX_PARTS}`);
  const parts = [];
  for (let index = 0; index < count; index += 1) {
    const chunkBytes = Math.min(GROUP_PART_MAX_BYTES, total - index * GROUP_PART_MAX_BYTES);
    const sizeClass = groupSizeClassFor(chunkBytes);
    parts.push({ index, chunkBytes, sizeClass, wireBytes: groupCapsuleWireBytes(sizeClass) });
  }
  return { count, parts, wireBytes: parts.reduce((sum, part) => sum + part.wireBytes, 0) };
}

function groupAad({ groupId, epoch, generation, senderGroupKey, seq }, header0, header1, bodyPrefix) {
  return concatBytes(
    encoder.encode('PGA2'), assertBytes('groupId', groupId, GROUP_ID_BYTES), u32be(epoch), u32be(generation),
    assertBytes('senderGroupKey', senderGroupKey, 32), u32be(seq), header0, header1, bodyPrefix,
  );
}

function privateShapedHeader0(sizeClass, random) {
  return concatBytes(
    encoder.encode('PH0C'),
    new Uint8Array([1, CAPSULE_PUBLISH_KIND.CONV, Number(sizeClass), CONTRACT_CRYPTO_SUITE.HYBRID]),
    random(32),
  );
}

function privateShapedHeader1(createdAtSec, random) {
  return concatBytes(
    encoder.encode('PH1B'), new Uint8Array([1, 0]),
    u32be(createdAtSec), u32be(createdAtSec + GROUP_CAPSULE_TTL_SECONDS), random(16),
  );
}

const PRIVATE_SENDER_RECOVERY_MAGIC = encoder.encode('PSR1');

function privateShapedBodyPrefix(nonce, random) {
  const messageId = random(16);
  const ephemeral = x25519.getPublicKey(random(32));
  const kem = ml_kem768.keygen(random(64));
  const kemCiphertext = ml_kem768.encapsulate(kem.publicKey, random(32)).cipherText;
  return concatBytes(
    encoder.encode('PLB1'), new Uint8Array([1, CONTRACT_CRYPTO_SUITE.HYBRID, GROUP_WIRE_BODY_FLAGS, 0]), messageId,
    assertBytes('nonce', nonce, GROUP_NONCE_BYTES), assertBytes('ephemeral', ephemeral, 32),
    assertBytes('kem ciphertext', kemCiphertext, MLKEM768_CIPHERTEXT_BYTES),
    PRIVATE_SENDER_RECOVERY_MAGIC, random(PLATHO_COMPACT_SENDER_RECOVERY_BYTES - PRIVATE_SENDER_RECOVERY_MAGIC.length),
  );
}

export async function sealGroupCapsules({ contentKey, kind, payload, context, firstSeq, sentAt, createdAtSec = sentAt, random = randomBytes }) {
  assertBytes('contentKey', contentKey, GROUP_KEY_BYTES);
  assertBytes('payload', payload);
  if (!KIND_VALUES.has(Number(kind))) throw new RangeError(`unknown group capsule kind ${kind}`);
  const plan = groupCapsulePlan(payload.length);
  const msgTag = random(4);
  const out = [];
  for (const part of plan.parts) {
    const seq = Number(firstSeq) + part.index;
    const header0 = privateShapedHeader0(part.sizeClass, random);
    const header1 = privateShapedHeader1(Number(createdAtSec), random);
    const nonce = random(GROUP_NONCE_BYTES);
    const prefix = privateShapedBodyPrefix(nonce, random);
    const plain = new Uint8Array(GROUP_PART_HEADER_BYTES + groupPartCapacity(part.sizeClass));
    plain.set(encoder.encode(GROUP_PART_MAGIC), 0);
    const view = new DataView(plain.buffer);
    view.setUint8(4, Number(kind));
    view.setUint8(5, part.index);
    view.setUint8(6, plan.count);
    view.setUint8(7, 0);
    plain.set(msgTag, 8);
    view.setUint32(12, payload.length);
    view.setUint32(16, part.chunkBytes);
    view.setUint32(20, Number(sentAt) >>> 0);
    const from = part.index * GROUP_PART_MAX_BYTES;
    plain.set(payload.subarray(from, from + part.chunkBytes), GROUP_PART_HEADER_BYTES);
    const sealed = await seal(contentKey, nonce, groupAad({ ...context, seq }, header0, header1, prefix), plain);
    out.push({ seq, sizeClass: part.sizeClass, header0, header1, body: concatBytes(prefix, sealed), wireBytes: part.wireBytes });
  }
  return out;
}

export async function openGroupCapsule({ contentKey, context, seq, header0, header1, body }) {
  assertBytes('contentKey', contentKey, GROUP_KEY_BYTES);
  assertBytes('header0', header0, GROUP_WIRE_HEADER0_BYTES);
  assertBytes('header1', header1, GROUP_WIRE_HEADER1_BYTES);
  assertBytes('body', body);
  if (body.length < GROUP_WIRE_BODY_PREFIX_BYTES + GROUP_PART_HEADER_BYTES + GROUP_TAG_BYTES) throw new RangeError('group body too short');
  const prefix = body.subarray(0, GROUP_WIRE_BODY_PREFIX_BYTES);
  const nonce = body.subarray(GROUP_WIRE_NONCE_OFFSET, GROUP_WIRE_NONCE_OFFSET + GROUP_NONCE_BYTES);
  const aad = groupAad({ ...context, seq: Number(seq) }, header0, header1, prefix);
  const plain = await open(contentKey, nonce, aad, body.subarray(GROUP_WIRE_BODY_PREFIX_BYTES));
  if (decoder.decode(plain.subarray(0, 4)) !== GROUP_PART_MAGIC) throw new Error('not a group part');
  const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const kind = view.getUint8(4);
  if (!KIND_VALUES.has(kind)) throw new RangeError(`unknown group capsule kind ${kind}`);
  const chunkBytes = view.getUint32(16);
  if (GROUP_PART_HEADER_BYTES + chunkBytes > plain.length) throw new RangeError('a part chunk overruns its capsule');
  return {
    kind,
    part: view.getUint8(5),
    parts: view.getUint8(6),
    msgTag: hex(plain.subarray(8, 12)),
    totalBytes: view.getUint32(12),
    chunkBytes,
    sentAt: view.getUint32(20),
    seq: Number(seq),
    chunk: plain.slice(GROUP_PART_HEADER_BYTES, GROUP_PART_HEADER_BYTES + chunkBytes),
  };
}

export function assembleGroupParts(parts) {
  const ordered = [...parts].sort((a, b) => a.part - b.part);
  if (ordered.length === 0) return null;
  const { parts: count, totalBytes: total, msgTag } = ordered[0];
  if (ordered.length !== count) return null;
  if (!Number.isInteger(total) || total < 0 || total > GROUP_MAX_PARTS * GROUP_SIZE_CLASSES[GROUP_SIZE_CLASSES.length - 1]) return null;
  const out = new Uint8Array(total);
  let at = 0;
  for (let index = 0; index < count; index += 1) {
    const piece = ordered[index];
    if (piece.part !== index || piece.parts !== count || piece.totalBytes !== total || piece.msgTag !== msgTag) return null;
    if (at + piece.chunk.length > total) return null;
    out.set(piece.chunk, at);
    at += piece.chunk.length;
  }
  return at === total ? out : null;
}


function encodeJson(value) {
  return encoder.encode(JSON.stringify(value));
}

function decodeJson(payload) {
  return JSON.parse(decoder.decode(payload));
}

const hex = (bytes) => [...assertBytes('bytes', bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (text) => {
  if (typeof text !== 'string' || text.length % 2 !== 0 || /[^0-9a-f]/i.test(text)) throw new TypeError('bad hex');
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
};

export function encodeGroupText({ text, replyTo = null, sentAt }) {
  if (typeof text !== 'string') throw new TypeError('group text must be a string');
  return encodeJson({ v: 1, text, ...(replyTo ? { replyTo } : {}), sentAt: Number(sentAt) });
}

export const GROUP_MEMBER_X25519_BYTES = 32;
export const GROUP_MEMBER_MLKEM_BYTES = 1184;

function boundedUtf8(bytes, max) {
  if (bytes.length <= max) return bytes;
  let end = max;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end);
}

function lenPrefixed(bytes, width) {
  bytes = boundedUtf8(bytes, width === 1 ? 255 : 65535);
  const head = width === 1 ? new Uint8Array([bytes.length]) : new Uint8Array([(bytes.length >>> 8) & 0xff, bytes.length & 0xff]);
  return concatBytes(head, bytes);
}

export function encodeGroupMembers(members) {
  const out = [new Uint8Array([(members.length >>> 8) & 0xff, members.length & 0xff])];
  for (const m of members) {
    const flags = (m.x25519PublicKey ? 1 : 0) | (m.mlKem768PublicKey ? 2 : 0);
    out.push(assertBytes('groupKey', m.groupKey, 32), new Uint8Array([flags]));
    if (m.x25519PublicKey) out.push(assertBytes('x25519PublicKey', m.x25519PublicKey, GROUP_MEMBER_X25519_BYTES));
    if (m.mlKem768PublicKey) out.push(assertBytes('mlKem768PublicKey', m.mlKem768PublicKey, GROUP_MEMBER_MLKEM_BYTES));
    out.push(lenPrefixed(encoder.encode(String(m.wallet ?? '')), 1));
    out.push(lenPrefixed(encoder.encode(String(m.keyId ?? '')), 1));
    out.push(lenPrefixed(encoder.encode(String(m.name ?? '')), 2));
  }
  return concatBytes(...out);
}

export function decodeGroupMembers(bytes, offset = 0) {
  assertBytes('bytes', bytes);
  let at = offset;
  const need = (n) => { if (at + n > bytes.length) throw new RangeError('member record overruns the payload'); };
  need(2);
  const count = (bytes[at] << 8) | bytes[at + 1]; at += 2;
  const members = [];
  const field = (width) => {
    need(width);
    const len = width === 1 ? bytes[at] : (bytes[at] << 8) | bytes[at + 1]; at += width;
    need(len);
    const text = decoder.decode(bytes.subarray(at, at + len)); at += len;
    return text;
  };
  for (let i = 0; i < count; i += 1) {
    need(33);
    const groupKey = bytes.slice(at, at + 32); at += 32;
    const flags = bytes[at]; at += 1;
    let x25519PublicKey = null; let mlKem768PublicKey = null;
    if (flags & 1) { need(GROUP_MEMBER_X25519_BYTES); x25519PublicKey = bytes.slice(at, at + GROUP_MEMBER_X25519_BYTES); at += GROUP_MEMBER_X25519_BYTES; }
    if (flags & 2) { need(GROUP_MEMBER_MLKEM_BYTES); mlKem768PublicKey = bytes.slice(at, at + GROUP_MEMBER_MLKEM_BYTES); at += GROUP_MEMBER_MLKEM_BYTES; }
    const wallet = field(1); const keyId = field(1); const name = field(2);
    members.push({ groupKey, wallet: wallet || null, keyId: keyId || null, name: groupNameIn(name), x25519PublicKey, mlKem768PublicKey });
  }
  return { members, offset: at };
}

export function groupMembersBytes(members) {
  return 2 + members.reduce((sum, m) => sum + 33 + (m.x25519PublicKey ? GROUP_MEMBER_X25519_BYTES : 0)
    + (m.mlKem768PublicKey ? GROUP_MEMBER_MLKEM_BYTES : 0)
    + 1 + encoder.encode(String(m.wallet ?? '')).length + 1 + encoder.encode(String(m.keyId ?? '')).length
    + 2 + encoder.encode(String(m.name ?? '')).length, 0);
}

function ownerSealOut(seal) {
  return seal && typeof seal.w === 'string' && seal.w.trim() && seal.w.length <= 128 && /^[0-9a-f]{128}$/.test(String(seal.s ?? '')) ? { os: { w: seal.w, s: String(seal.s) } } : {};
}
function ownerSealIn(value) {
  return value && typeof value === 'object' && typeof value.w === 'string' && value.w.trim() && value.w.length <= 128 && /^[0-9a-f]{128}$/i.test(String(value.s ?? ''))
    ? { ownerSeal: { wallet: value.w, signature: unhex(String(value.s)) } } : {};
}
const HEX32 = /^[0-9a-f]{64}$/;
const HEX64 = /^[0-9a-f]{128}$/;
export const GROUP_ROOT_LINKS_MAX = 64;
const GROUP_LINK_PLACE = /^\d{1,10}\.\d{1,10}\.\d{1,10}$/;
export function groupRootIn(value) {
  if (!value || typeof value !== 'object') return null;
  const k = String(value.k ?? '').toLowerCase(); const f = String(value.f ?? '').toLowerCase(); const s = String(value.s ?? '').toLowerCase();
  if (!HEX32.test(k) || !HEX32.test(f) || !HEX64.test(s)) return null;
  const links = Array.isArray(value.l) ? value.l : [];
  if (links.length > GROUP_ROOT_LINKS_MAX) return null;
  const l = [];
  for (const link of links) {
    const key = String(link?.[0] ?? '').toLowerCase(); const sig = String(link?.[1] ?? '').toLowerCase(); const place = link?.[2];
    if (!HEX32.test(key) || !HEX64.test(sig)) return null;
    l.push(typeof place === 'string' && GROUP_LINK_PLACE.test(place) ? [key, sig, place] : [key, sig]);
  }
  return { k, f, s, l };
}
export function groupRootBytes(wire) {
  const r = groupRootIn(wire);
  return r ? { foundingKey: unhex(r.k), founderKey: unhex(r.f), signature: unhex(r.s), links: r.l.map(([key, sig]) => ({ key: unhex(key), signature: unhex(sig) })) } : null;
}
export function groupRootOfFounding(founding) {
  return { k: hex(founding.foundingKey), f: hex(founding.founderKey), s: hex(founding.signature), l: [] };
}
export function encodeGroupRoster({ members, admins, name = null, owner = null, avatar = null, sentAt = 0, asOf = null, muted = null, hidden = null, entryFee = undefined, removals = null, pins = null, ownerSeal = null, kc = false }) {
  const head = encodeJson({
    v: 1,
    ...(kc === true ? { kc: true } : {}),
    ...(name ? { name } : {}),
    ...ownerSealOut(ownerSeal),
    ...(owner ? { owner: hex(owner) } : {}),
    ...(asOf && typeof asOf === 'object' && Object.keys(asOf).length > 0
      ? { asOf: Object.fromEntries(Object.entries(asOf).map(([admin, at]) => [String(admin), { epoch: Number(at.epoch), seq: Number(at.seq), ...(at.g === undefined || at.g === null ? {} : { g: Number(at.g) }) }])) }
      : {}),
    ...(avatar ? { avatar: avatarPointerOut(avatar) } : {}),
    ...(Array.isArray(muted) ? { muted: muted.map((k) => hex(k)) } : {}),
    ...(hidden && typeof hidden === 'object' ? { hidden: groupHiddenIn(hidden) } : {}),
    ...(entryFee === undefined ? {} : { entryFee: groupEntryFeeIn(entryFee) }),
    ...(removals && typeof removals === 'object' ? { removals: groupRemovalsIn(removals) } : {}),
    ...(pins && typeof pins === 'object' && Object.keys(pins).length > 0 ? { pins: Object.fromEntries(Object.entries(pins).slice(-512)) } : {}),
    admins: admins.map((a) => hex(a)),
    sentAt: Number(sentAt),
  });
  return concatBytes(u32be(head.length), head, encodeGroupMembers(members));
}

export function groupAvatarSecretIn(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(text) && !/^0{64}$/.test(text) ? text : null;
}

function avatarPointerOut(avatar) {
  const key = groupAvatarSecretIn(avatar.key);
  return {
    epoch: Number(avatar.epoch), seq: Number(avatar.seq), parts: Number(avatar.parts),
    hash: String(avatar.hash), w: Number(avatar.width) || 0, h: Number(avatar.height) || 0,
    ...(key ? { k: key } : {}),
  };
}

function decodeAvatarPointer(value) {
  if (!value) return null;
  const key = groupAvatarSecretIn(value.k);
  return {
    epoch: Number(value.epoch), seq: Number(value.seq), parts: Number(value.parts),
    hash: String(value.hash), width: Number(value.w) || 0, height: Number(value.h) || 0,
    ...(key ? { key } : {}),
  };
}

function decodeGroupRoster(payload) {
  assertBytes('payload', payload);
  if (payload.length < 4) throw new RangeError('roster payload too short');
  const headLen = readU32be(payload, 0);
  const value = decodeJson(payload.subarray(4, 4 + headLen));
  if (Number(value?.v) !== 1) throw new RangeError(`unsupported group payload version ${value?.v}`);
  const { members } = decodeGroupMembers(payload, 4 + headLen);
  const asOf = {};
  for (const [admin, at] of Object.entries(value.asOf ?? {})) {
    if (typeof admin !== 'string' || !/^[0-9a-f]{64}$/i.test(admin)) continue;
    const epoch = Number(at?.epoch); const seq = Number(at?.seq);
    const g = at?.g === undefined || at?.g === null ? null : Number(at.g);
    if (Number.isFinite(epoch) && Number.isFinite(seq)) asOf[admin.toLowerCase()] = { epoch, seq, ...(Number.isFinite(g) ? { g } : {}) };
  }
  return {
    name: groupNameIn(value.name),
    owner: value.owner ? unhex(value.owner) : null,
    avatar: decodeAvatarPointer(value.avatar),
    admins: (value.admins ?? []).map(unhex),
    members,
    sentAt: Number(value.sentAt ?? 0),
    asOf,
    ...(value.kc === true ? { kc: true } : {}),
    muted: Array.isArray(value.muted) ? value.muted.filter((k) => /^[0-9a-f]{64}$/i.test(String(k))).map(unhex) : null,
    hidden: value.hidden && typeof value.hidden === 'object' ? groupHiddenIn(value.hidden) : null,
    entryFee: 'entryFee' in value ? groupEntryFeeIn(value.entryFee) : undefined,
    removals: value.removals && typeof value.removals === 'object' ? groupRemovalsIn(value.removals) : null,
    ...ownerSealIn(value.os),
    pins: value.pins && typeof value.pins === 'object'
      ? Object.fromEntries(Object.entries(value.pins).slice(-512).filter(([k, pin]) => /^[0-9a-f]{64}$/i.test(String(k)) && /^[0-9a-f]{32}$/.test(String(pin))).map(([k, pin]) => [String(k).toLowerCase(), String(pin)]))
      : null,
  };
}

const ADMIT_SEEN_TAG = 0x41;
const ADMIT_SEEN_LANES_MAX = 32;
function admitSeenBytes(asOf) {
  if (!asOf || typeof asOf !== 'object') return new Uint8Array(0);
  const lanes = Object.entries(asOf).filter(([lane, at]) => /^[0-9a-f]{64}$/i.test(String(lane)) && at && typeof at === 'object'
    && [at.g ?? 0, at.epoch, at.seq].every((n) => Number.isSafeInteger(Number(n)) && Number(n) >= 0)).slice(0, ADMIT_SEEN_LANES_MAX)
    .map(([lane, at]) => [String(lane).toLowerCase().slice(0, 16), [Number(at.g ?? 0), Number(at.epoch), Number(at.seq)]]);
  if (lanes.length === 0) return new Uint8Array(0);
  const body = encoder.encode(JSON.stringify(Object.fromEntries(lanes)));
  return concatBytes(new Uint8Array([ADMIT_SEEN_TAG, (body.length >> 8) & 0xff, body.length & 0xff]), body);
}
function admitSeenIn(payload, at) {
  if (!(payload.length >= at + 3) || payload[at] !== ADMIT_SEEN_TAG) return null;
  const length = (payload[at + 1] << 8) | payload[at + 2];
  if (at + 3 + length > payload.length) return null;
  try {
    const value = JSON.parse(decoder.decode(payload.subarray(at + 3, at + 3 + length)));
    const out = {};
    for (const [lane, place] of Object.entries(value && typeof value === 'object' ? value : {}).slice(0, ADMIT_SEEN_LANES_MAX)) {
      if (!/^[0-9a-f]{16}$/.test(lane) || !Array.isArray(place) || place.length !== 3 || !place.every((n) => Number.isSafeInteger(n) && n >= 0)) continue;
      out[lane] = { g: place[0], epoch: place[1], seq: place[2] };
    }
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}
const ADMIT_ASKED_TAG = 0x51;
function admitAskedBytes(asked, count) {
  if (!Array.isArray(asked) || asked.length !== count || count === 0 || count > 0xffff) return new Uint8Array(0);
  const moments = asked.map((n) => (Number.isSafeInteger(Number(n)) && Number(n) > 0 && Number(n) <= 0xffffffff ? Number(n) : 0));
  if (!moments.some((n) => n > 0)) return new Uint8Array(0);
  return concatBytes(new Uint8Array([ADMIT_ASKED_TAG, (count >> 8) & 0xff, count & 0xff]), ...moments.map((n) => u32be(n)));
}
function admitAskedIn(payload, at, count) {
  if (!(payload.length >= at + 3) || payload[at] !== ADMIT_ASKED_TAG) return null;
  const n = (payload[at + 1] << 8) | payload[at + 2];
  if (n !== count || at + 3 + 4 * n > payload.length) return null;
  return Array.from({ length: n }, (_, i) => readU32be(payload, at + 3 + 4 * i));
}
export function encodeGroupAdmit({ members, sentAt, asOf = null, asked = null }) {
  return concatBytes(u32be(Number(sentAt) >>> 0), encodeGroupMembers(members), admitSeenBytes(asOf), admitAskedBytes(asked, members.length));
}

function decodeGroupAdmit(payload) {
  assertBytes('payload', payload);
  if (payload.length < 6) throw new RangeError('admit payload too short');
  const { members, offset } = decodeGroupMembers(payload, 4);
  const asOf = admitSeenIn(payload, offset);
  const seenEnd = payload.length >= offset + 3 && payload[offset] === ADMIT_SEEN_TAG ? offset + 3 + ((payload[offset + 1] << 8) | payload[offset + 2]) : offset;
  const asked = admitAskedIn(payload, seenEnd, members.length);
  return { sentAt: readU32be(payload, 0), members, ...(asOf ? { asOf } : {}), ...(asked ? { asked } : {}) };
}

export function encodeGroupProfile({ name = undefined, avatar = undefined, entryFee = undefined, sentAt }) {
  return encodeJson({
    v: 1,
    ...(name === undefined ? {} : { name }),
    ...(entryFee === undefined ? {} : { entryFee: groupEntryFeeIn(entryFee) }),
    ...(avatar === undefined ? {} : { avatar: avatar ? avatarPointerOut(avatar) : null }),
    sentAt: Number(sentAt),
  });
}

export function encodeGroupLeave({ groupKey, sentAt, waiting = false }) {
  return encodeJson({ v: 1, groupKey: hex(groupKey), ...(waiting ? { waiting: true } : {}), sentAt: Number(sentAt) });
}

export function encodeGroupMute({ groupKey, lift = false, sentAt }) {
  return encodeJson({ v: 1, groupKey: hex(groupKey), ...(lift ? { lift: true } : {}), sentAt: Number(sentAt) });
}

export function encodeGroupHide({ key, lift = false, excerpt = '', sentAt }) {
  if (!isGroupRowKey(key)) throw new RangeError('a hidden row is named by its key');
  return encodeJson({ v: 1, key, ...(lift ? { lift: true } : { excerpt: groupExcerptIn(excerpt) }), sentAt: Number(sentAt) });
}

export function encodeGroupRemove({ groupKey, generation, envelope = null, sentAt, also = null, leave = false }) {
  const head = encodeJson({
    v: 1, groupKey: hex(groupKey), generation: Number(generation), sentAt: Number(sentAt),
    envelope: envelope ? assertBytes('envelope', envelope).length : 0,
    ...(Array.isArray(also) && also.length > 0
      ? { also: also.slice(0, GROUP_REMOVE_ALSO_MAX).map(([k, at]) => [k instanceof Uint8Array ? hex(k) : String(k), Number(at) || 0]) }
      : {}),
    ...(leave ? { leave: true } : {}),
  });
  return concatBytes(u32be(head.length), head, envelope ?? new Uint8Array(0));
}

function decodeGroupRemove(payload) {
  assertBytes('payload', payload);
  if (payload.length < 4) throw new RangeError('remove payload too short');
  const headLen = readU32be(payload, 0);
  const value = decodeJson(payload.subarray(4, 4 + headLen));
  if (Number(value?.v) !== 1) throw new RangeError(`unsupported group payload version ${value?.v}`);
  const envelopeBytes = Number(value.envelope ?? 0);
  if (4 + headLen + envelopeBytes > payload.length) throw new RangeError('remove envelope overruns the payload');
  return {
    groupKey: unhex(value.groupKey),
    generation: Number(value.generation),
    envelope: envelopeBytes > 0 ? payload.slice(4 + headLen, 4 + headLen + envelopeBytes) : null,
    sentAt: Number(value.sentAt ?? 0),
    leave: value.leave === true,
    also: Array.isArray(value.also)
      ? value.also.slice(0, GROUP_REMOVE_ALSO_MAX).filter((e) => Array.isArray(e) && /^[0-9a-f]{64}$/i.test(String(e[0])) && Number.isFinite(Number(e[1])))
        .map((e) => [unhex(String(e[0])), Number(e[1])])
      : [],
  };
}

export function encodeGroupAdmins({ admins, owner = null, sentAt, ownerSeal = null, link = null }) {
  return encodeJson({
    v: 1,
    admins: admins.map((a) => hex(a)),
    ...(owner ? { owner: hex(owner) } : {}),
    ...ownerSealOut(ownerSeal),
    ...(typeof link === 'string' && HEX64.test(link) ? { ln: link } : {}),
    sentAt: Number(sentAt),
  });
}

export function encodeGroupAvatar({ bytes, width, height, sentAt, format = GROUP_AVATAR_FORMAT_WEBP }) {
  assertBytes('bytes', bytes);
  if (bytes.length === 0) throw new RangeError('an avatar cannot be empty');
  const out = new Uint8Array(GROUP_AVATAR_HEADER_BYTES + bytes.length);
  out.set(encoder.encode(GROUP_AVATAR_MAGIC), 0);
  const view = new DataView(out.buffer);
  view.setUint8(4, 1);
  view.setUint8(5, Number(format));
  view.setUint16(6, Number(width) & 0xffff);
  view.setUint16(8, Number(height) & 0xffff);
  view.setUint32(10, Number(sentAt) >>> 0);
  out.set(bytes, GROUP_AVATAR_HEADER_BYTES);
  return out;
}

function decodeGroupAvatar(payload) {
  assertBytes('payload', payload);
  if (payload.length < GROUP_AVATAR_HEADER_BYTES) throw new RangeError('avatar payload is shorter than its header');
  if (decoder.decode(payload.subarray(0, 4)) !== GROUP_AVATAR_MAGIC) throw new RangeError('not a group avatar');
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const version = view.getUint8(4);
  if (version !== 1) throw new RangeError(`unsupported avatar version ${version}`);
  return {
    format: view.getUint8(5),
    width: view.getUint16(6),
    height: view.getUint16(8),
    sentAt: view.getUint32(10),
    bytes: payload.slice(GROUP_AVATAR_HEADER_BYTES),
  };
}

export async function groupAvatarHash(bytes) {
  return hex(new Uint8Array(await getSubtle().digest('SHA-256', assertBytes('bytes', bytes))));
}

export function decodeGroupPayload(kind, payload) {
  if (Number(kind) === GROUP_KIND.AVATAR) return decodeGroupAvatar(payload);
  if (Number(kind) === GROUP_KIND.REMOVE) return decodeGroupRemove(payload);
  if (Number(kind) === GROUP_KIND.ROSTER) return decodeGroupRoster(payload);
  if (Number(kind) === GROUP_KIND.ADMIT) return decodeGroupAdmit(payload);
  const value = decodeJson(payload);
  if (Number(value?.v) !== 1) throw new RangeError(`unsupported group payload version ${value?.v}`);
  switch (Number(kind)) {
    case GROUP_KIND.TEXT:
      return { text: String(value.text ?? '').slice(0, GROUP_TEXT_MAX_CHARS), replyTo: value.replyTo ?? null, sentAt: Number(value.sentAt ?? 0) };
    case GROUP_KIND.PROFILE:
      return {
        ...('name' in value ? { name: groupNameIn(value.name) } : {}),
        ...('avatar' in value ? { avatar: decodeAvatarPointer(value.avatar) } : {}),
        ...('entryFee' in value ? { entryFee: groupEntryFeeIn(value.entryFee) } : {}),
        sentAt: Number(value.sentAt ?? 0),
      };
    case GROUP_KIND.LEAVE:
      return { groupKey: unhex(value.groupKey), ...(value.waiting === true ? { waiting: true } : {}), sentAt: Number(value.sentAt ?? 0) };
    case GROUP_KIND.MUTE:
      return { groupKey: unhex(value.groupKey), lift: value.lift === true, sentAt: Number(value.sentAt ?? 0) };
    case GROUP_KIND.HIDE:
      if (!isGroupRowKey(value.key)) throw new RangeError('a hidden row is named by its key');
      return { key: value.key, lift: value.lift === true, excerpt: groupExcerptIn(value.excerpt), sentAt: Number(value.sentAt ?? 0) };
    case GROUP_KIND.ADMIN:
      return {
        admins: (value.admins ?? []).map(unhex),
        owner: value.owner ? unhex(value.owner) : null,
        ...ownerSealIn(value.os),
        ...(typeof value.ln === 'string' && HEX64.test(value.ln) ? { link: value.ln } : {}),
        sentAt: Number(value.sentAt ?? 0),
      };
    default:
      throw new RangeError(`unknown group capsule kind ${kind}`);
  }
}


const REKEY_SALT = 'PLATHO.GROUP.REKEY.SALT.V1';
const REKEY_INFO = 'PLATHO.GROUP.REKEY.V1';
const REKEY_TAG_SALT = 'PLATHO.GROUP.REKEY.TAG.SALT.V1';
const REKEY_TAG_INFO = 'PLATHO.GROUP.REKEY.TAG.V1';

async function rekeyEntryTag({ groupId, memberGroupKey, generation }) {
  return hkdf(
    memberGroupKey,
    encoder.encode(REKEY_TAG_SALT),
    concatBytes(encoder.encode(REKEY_TAG_INFO), groupId, u32be(generation)),
    GROUP_ENTRY_TAG_BYTES,
  );
}

async function rekeyWrapKey({ groupId, generation, kemShared, dhShared, memberGroupKey }) {
  return hkdf(
    concatBytes(kemShared, dhShared),
    encoder.encode(REKEY_SALT),
    concatBytes(encoder.encode(REKEY_INFO), groupId, u32be(generation), memberGroupKey),
    GROUP_KEY_BYTES,
  );
}

export function isValidMemberKeys({ x25519PublicKey = null, mlKem768PublicKey = null } = {}) {
  if (!x25519PublicKey && !mlKem768PublicKey) return true;
  if (!(x25519PublicKey instanceof Uint8Array) || x25519PublicKey.length !== 32) return false;
  if (!(mlKem768PublicKey instanceof Uint8Array) || mlKem768PublicKey.length !== 1184) return false;
  return groupMemberKeysWrappable({ x25519PublicKey, mlKem768PublicKey });
}

export const GROUP_REKEY_ENTRY_BYTES_V2 = GROUP_KEY_BYTES + MLKEM768_CIPHERTEXT_BYTES + GROUP_NONCE_BYTES + GROUP_KEY_BYTES + GROUP_TAG_BYTES;
const REKEY_SEED_SALT = 'PLATHO.GROUP.REKEY.SEED.V2';
const rekeySeed = ({ groupId, generation, newKey }) => hkdf(newKey, encoder.encode(REKEY_SEED_SALT), concatBytes(groupId, u32be(generation)), 32);
const rekeyDerived = (seed, label, groupKey, length) => hkdf(seed, encoder.encode(REKEY_SEED_SALT), concatBytes(encoder.encode(label), groupKey ?? new Uint8Array(0)), length);
const REKEY_ENTRIES_PER_TURN = 8;
const nextTurn = () => new Promise((resolve) => { setTimeout(resolve, 0); });

async function rekeyEntryV2({ seed, eph, groupId, generation, newKey, member }) {
  const coins = await rekeyDerived(seed, 'kem', member.groupKey, 32);
  const kem = ml_kem768.encapsulate(member.mlKem768PublicKey, coins);
  const dhShared = x25519.getSharedSecret(eph, member.x25519PublicKey);
  const wrapKey = await rekeyWrapKey({ groupId, generation, kemShared: kem.sharedSecret, dhShared, memberGroupKey: member.groupKey });
  const nonce = await rekeyDerived(seed, 'nonce', member.groupKey, GROUP_NONCE_BYTES);
  const wrapped = await seal(wrapKey, nonce, concatBytes(groupId, u32be(generation), member.groupKey), newKey);
  return concatBytes(member.groupKey, kem.cipherText, nonce, wrapped);
}

async function rekeyEntryV1({ seed, eph, groupId, generation, newKey, member }) {
  const coins = await rekeyDerived(seed, 'kem', member.groupKey, 32);
  const kem = ml_kem768.encapsulate(member.mlKem768PublicKey, coins);
  const dhShared = x25519.getSharedSecret(eph, member.x25519PublicKey);
  const wrapKey = await rekeyWrapKey({ groupId, generation, kemShared: kem.sharedSecret, dhShared, memberGroupKey: member.groupKey });
  const nonce = await rekeyDerived(seed, 'nonce', member.groupKey, GROUP_NONCE_BYTES);
  const tag = await rekeyEntryTag({ groupId, memberGroupKey: member.groupKey, generation });
  const wrapped = await seal(wrapKey, nonce, concatBytes(groupId, u32be(generation), tag), newKey);
  return concatBytes(tag, kem.cipherText, nonce, wrapped);
}

export async function sealGroupRekeyEnvelope({ groupId, generation, newKey, members, onSkipped = null }) {
  assertBytes('groupId', groupId, GROUP_ID_BYTES);
  assertBytes('newKey', newKey, GROUP_KEY_BYTES);
  if (!Array.isArray(members) || members.length === 0) throw new RangeError('a rekey needs at least one recipient');
  const recipients = new Map();
  for (const member of members) {
    try {
      const groupKey = assertBytes('member.groupKey', member.groupKey, 32);
      if (!groupMemberKeysWrappable(member)) throw new RangeError('keys a rekey cannot wrap to');
      recipients.set(hex(groupKey), { groupKey, x25519PublicKey: member.x25519PublicKey, mlKem768PublicKey: member.mlKem768PublicKey });
    } catch (error) {
      try { onSkipped?.(member, error); } catch { }
    }
  }
  if (recipients.size === 0) throw new RangeError('a rekey could wrap to no recipient');
  const sorted = [...recipients.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([, member]) => member);
  const seed = await rekeySeed({ groupId, generation, newKey });
  const eph = await rekeyDerived(seed, 'eph', null, 32);
  const entries = [];
  for (let i = 0; i < sorted.length; i += 1) {
    if (i > 0 && i % REKEY_ENTRIES_PER_TURN === 0) await nextTurn();
    entries.push(await rekeyEntryV1({ seed, eph, groupId, generation, newKey, member: sorted[i] }));
  }
  return concatBytes(encoder.encode('PGR1'), u32be(generation), u32be(entries.length), x25519.getPublicKey(eph), ...entries);
}

const X25519_P = 2n ** 255n - 19n;
const leBig = (bytes) => { let v = 0n; for (let i = bytes.length - 1; i >= 0; i -= 1) v = (v << 8n) | BigInt(bytes[i]); return v; };
const X25519_SMALL_ORDER = new Set([0n, 1n, X25519_P - 1n,
  leBig(unhex('e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800')),
  leBig(unhex('5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157'))]);
const wrappableMemo = new WeakMap();
export function groupMemberKeysWrappable(member) {
  const x = member?.x25519PublicKey;
  const k = member?.mlKem768PublicKey;
  if (!(x instanceof Uint8Array) || x.length !== 32 || !(k instanceof Uint8Array) || k.length !== GROUP_MEMBER_MLKEM_BYTES) return false;
  const known = wrappableMemo.get(k);
  if (known && known.x === x) return known.ok;
  const u = leBig(Uint8Array.from(x, (byte, i) => (i === 31 ? byte & 0x7f : byte))) % X25519_P;
  let ok = !X25519_SMALL_ORDER.has(u);
  for (let i = 0; ok && i < 1152; i += 3) {
    const lo = k[i] | ((k[i + 1] & 0x0f) << 8);
    const hi = (k[i + 1] >> 4) | (k[i + 2] << 4);
    if (lo >= 3329 || hi >= 3329) ok = false;
  }
  wrappableMemo.set(k, { x, ok });
  return ok;
}

export function groupRekeyEnvelopeRecipients(envelope) {
  if (!(envelope instanceof Uint8Array) || envelope.length < 44 || decoder.decode(envelope.subarray(0, 4)) !== 'PGR2') return null;
  const count = readU32be(envelope, 8);
  if (envelope.length !== 44 + count * GROUP_REKEY_ENTRY_BYTES_V2) return null;
  const out = [];
  for (let i = 0; i < count; i += 1) { const at = 44 + i * GROUP_REKEY_ENTRY_BYTES_V2; out.push(hex(envelope.subarray(at, at + 32))); }
  return out;
}

export async function verifyGroupRekeyEnvelope({ groupId, envelope, newKey, pairOf, only = null }) {
  const valid = new Set();
  const invalid = new Set();
  const answer = (ok, extra = {}) => ({ ok, legacy: false, recipients: null, valid, invalid, ...extra });
  if (!(envelope instanceof Uint8Array) || envelope.length < 44) return answer(false);
  const magic = decoder.decode(envelope.subarray(0, 4));
  if (magic !== 'PGR1' && magic !== 'PGR2') return answer(false);
  const generation = readU32be(envelope, 4);
  const count = readU32be(envelope, 8);
  const entryBytes = magic === 'PGR2' ? GROUP_REKEY_ENTRY_BYTES_V2 : GROUP_REKEY_ENTRY_BYTES;
  if (envelope.length !== 44 + count * entryBytes) return answer(false);
  let seed;
  let eph;
  try {
    seed = await rekeySeed({ groupId, generation, newKey });
    eph = await rekeyDerived(seed, 'eph', null, 32);
  } catch { return answer(false); }
  const ephPublic = x25519.getPublicKey(eph);
  let derived = true;
  for (let i = 0; i < 32; i += 1) if (ephPublic[i] !== envelope[12 + i]) derived = false;
  if (!derived) return answer(false, { legacy: magic === 'PGR1' });
  const at = new Map();
  let recipients = null;
  if (magic === 'PGR2') {
    recipients = groupRekeyEnvelopeRecipients(envelope) ?? [];
    for (let i = 1; i < recipients.length; i += 1) if (!(recipients[i - 1] < recipients[i])) return answer(false, { recipients });
    recipients.forEach((id, i) => { if (!only || only.has(id)) at.set(id, 44 + i * entryBytes); });
  } else {
    if (!only) return answer(false);
    const byTag = new Map();
    for (let i = 0; i < count; i += 1) {
      const tagHex = hex(envelope.subarray(44 + i * entryBytes, 44 + i * entryBytes + GROUP_ENTRY_TAG_BYTES));
      byTag.set(tagHex, byTag.has(tagHex) ? -1 : 44 + i * entryBytes);
    }
    for (const id of only) {
      const tagHex = hex(await rekeyEntryTag({ groupId, memberGroupKey: unhex(id), generation }));
      if (!byTag.has(tagHex)) continue;
      if (byTag.get(tagHex) < 0) { invalid.add(id); continue; }
      at.set(id, byTag.get(tagHex));
    }
  }
  let unknown = false;
  let done = 0;
  for (const [id, offset] of at) {
    const pair = pairOf(id);
    if (!pair?.x25519PublicKey || !pair?.mlKem768PublicKey) { unknown = true; continue; }
    if (done > 0 && done % REKEY_ENTRIES_PER_TURN === 0) await nextTurn();
    done += 1;
    let entry;
    try {
      const member = { groupKey: unhex(id), x25519PublicKey: pair.x25519PublicKey, mlKem768PublicKey: pair.mlKem768PublicKey };
      entry = magic === 'PGR2' ? await rekeyEntryV2({ seed, eph, groupId, generation, newKey, member }) : await rekeyEntryV1({ seed, eph, groupId, generation, newKey, member });
    } catch { invalid.add(id); continue; }
    let same = entry.length === entryBytes;
    for (let j = 0; same && j < entry.length; j += 1) if (entry[j] !== envelope[offset + j]) same = false;
    (same ? valid : invalid).add(id);
  }
  return answer(invalid.size > 0 ? false : (unknown ? null : true), { recipients });
}

export async function groupRekeyEnvelopeNames({ groupId, envelope, memberGroupKeys }) {
  const out = new Set();
  const listed = groupRekeyEnvelopeRecipients(envelope);
  if (listed) {
    const named = new Set(listed);
    for (const key of memberGroupKeys ?? []) if (key instanceof Uint8Array && named.has(hex(key))) out.add(hex(key));
    return out;
  }
  if (!(envelope instanceof Uint8Array) || envelope.length < 44 || decoder.decode(envelope.subarray(0, 4)) !== 'PGR1') return out;
  const generation = readU32be(envelope, 4);
  const count = readU32be(envelope, 8);
  if (envelope.length !== 44 + count * GROUP_REKEY_ENTRY_BYTES) return out;
  const tags = new Set();
  for (let i = 0; i < count; i += 1) { const at = 44 + i * GROUP_REKEY_ENTRY_BYTES; tags.add(hex(envelope.subarray(at, at + GROUP_ENTRY_TAG_BYTES))); }
  for (const key of memberGroupKeys ?? []) {
    if (!(key instanceof Uint8Array) || key.length !== 32) continue;
    if (tags.has(hex(await rekeyEntryTag({ groupId, memberGroupKey: key, generation })))) out.add(hex(key));
  }
  return out;
}

export async function openGroupRekeyEnvelope({ groupId, envelope, memberGroupKey, x25519SecretKey, mlKem768SecretKey }) {
  assertBytes('envelope', envelope);
  assertBytes('memberGroupKey', memberGroupKey, 32);
  if (envelope.length < 12 + 32) throw new RangeError('rekey envelope is truncated');
  if (decoder.decode(envelope.subarray(0, 4)) === 'PGR2') {
    const generation = readU32be(envelope, 4);
    const count = readU32be(envelope, 8);
    if (envelope.length !== 44 + count * GROUP_REKEY_ENTRY_BYTES_V2) throw new RangeError('rekey envelope length does not match its count');
    const ephPublic = envelope.slice(12, 44);
    const mine = hex(memberGroupKey);
    for (let i = 0; i < count; i += 1) {
      const at = 44 + i * GROUP_REKEY_ENTRY_BYTES_V2;
      if (hex(envelope.subarray(at, at + 32)) !== mine) continue;
      const kemCipherText = envelope.slice(at + 32, at + 32 + MLKEM768_CIPHERTEXT_BYTES);
      const nonceAt = at + 32 + MLKEM768_CIPHERTEXT_BYTES;
      const nonce = envelope.slice(nonceAt, nonceAt + GROUP_NONCE_BYTES);
      const wrapped = envelope.slice(nonceAt + GROUP_NONCE_BYTES, at + GROUP_REKEY_ENTRY_BYTES_V2);
      const kemShared = ml_kem768.decapsulate(kemCipherText, assertBytes('mlKem768SecretKey', mlKem768SecretKey, 2400));
      const dhShared = x25519.getSharedSecret(assertBytes('x25519SecretKey', x25519SecretKey, 32), ephPublic);
      const wrapKey = await rekeyWrapKey({ groupId, generation, kemShared, dhShared, memberGroupKey });
      const key = await open(wrapKey, nonce, concatBytes(groupId, u32be(generation), memberGroupKey), wrapped);
      return { generation, key: assertBytes('unwrapped key', key, GROUP_KEY_BYTES), version: 2 };
    }
    return null;
  }
  if (decoder.decode(envelope.subarray(0, 4)) !== 'PGR1') throw new Error('not a rekey envelope');
  const generation = readU32be(envelope, 4);
  const count = readU32be(envelope, 8);
  const ephPublic = envelope.slice(12, 44);
  const entrySize = GROUP_REKEY_ENTRY_BYTES;
  if (envelope.length !== 44 + count * entrySize) throw new RangeError('rekey envelope length does not match its count');
  const tag = await rekeyEntryTag({ groupId, memberGroupKey, generation });
  for (let i = 0; i < count; i += 1) {
    const at = 44 + i * entrySize;
    let mine = true;
    for (let b = 0; b < GROUP_ENTRY_TAG_BYTES; b += 1) if (envelope[at + b] !== tag[b]) { mine = false; break; }
    if (!mine) continue;
    const kemCipherText = envelope.slice(at + GROUP_ENTRY_TAG_BYTES, at + GROUP_ENTRY_TAG_BYTES + MLKEM768_CIPHERTEXT_BYTES);
    const nonceAt = at + GROUP_ENTRY_TAG_BYTES + MLKEM768_CIPHERTEXT_BYTES;
    const nonce = envelope.slice(nonceAt, nonceAt + GROUP_NONCE_BYTES);
    const wrapped = envelope.slice(nonceAt + GROUP_NONCE_BYTES, at + entrySize);
    const kemShared = ml_kem768.decapsulate(kemCipherText, assertBytes('mlKem768SecretKey', mlKem768SecretKey, 2400));
    const dhShared = x25519.getSharedSecret(assertBytes('x25519SecretKey', x25519SecretKey, 32), ephPublic);
    const wrapKey = await rekeyWrapKey({ groupId, generation, kemShared, dhShared, memberGroupKey });
    const key = await open(wrapKey, nonce, concatBytes(groupId, u32be(generation), tag), wrapped);
    return { generation, key: assertBytes('unwrapped key', key, GROUP_KEY_BYTES) };
  }
  return null;
}


export const GROUP_INVITE_PREFIX = 'platho.group.invite.v1:';

const B64URL = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const UNB64URL = (text) => {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
};

export function encodeGroupInviteToken(secret) {
  const payload = encodeJson({
    v: 1,
    g: String(secret.groupId),
    k: String(secret.key),
    e: Number(secret.epoch),
    n: Number(secret.generation),
    ...(secret.name ? { t: String(secret.name) } : {}),
    ...(secret.inviter ? { i: String(secret.inviter) } : {}),
    ...(Array.isArray(secret.admins) && secret.admins.length > 0 ? { m: secret.admins.slice(0, 32).map(String) } : {}),
    ...(secret.rosterKey ? { r: String(secret.rosterKey) } : {}),
    ...(secret.snapshot ? {
      p: {
        e: Number(secret.snapshot.epoch), g: Number(secret.snapshot.generation),
        a: String(secret.snapshot.admin), s: Number(secret.snapshot.seq), n: Number(secret.snapshot.parts),
      },
    } : {}),
    ...(secret.admitted === true ? { a: 1 } : {}),
    ...(Array.isArray(secret.chain) && secret.chain.length > 0
      ? { c: secret.chain.slice(0, 8).map((link) => [Number(link.generation), String(link.key), Number(link.epoch)]) }
      : {}),
    ...(Number.isFinite(Number(secret.at)) && Number(secret.at) > 0 ? { w: Math.floor(Number(secret.at)) } : {}),
    ...(typeof secret.for === 'string' && /^[0-9a-f]{64}$/i.test(secret.for) ? { f: secret.for.toLowerCase() } : {}),
    ...ownerSealOut(secret.ownerSeal),
    ...(groupRootIn(secret.root) ? { ro: groupRootIn(secret.root) } : {}),
    ...(Array.isArray(secret.refused) && secret.refused.some((d) => /^[0-9a-f]{16}$/.test(String(d))) ? { x: secret.refused.filter((d) => /^[0-9a-f]{16}$/.test(String(d))).slice(0, 8) } : {}),
  });
  return `${GROUP_INVITE_PREFIX}${B64URL(payload)}`;
}

export const GROUP_ASK_PREFIX = 'platho.group.ask.v1:';

const ASK_ID_BYTES = 32;
const ASK_WALLET_BYTES = 36;
const ASK_HEAD_BYTES = 1 + ASK_ID_BYTES + ASK_WALLET_BYTES + 1;
const ASK_FEE_BYTES = 8;
const ASK_HEAD2_BYTES = 1 + ASK_ID_BYTES + ASK_WALLET_BYTES + ASK_WALLET_BYTES + ASK_FEE_BYTES + 1;
const ASK_MAX_NAME_BYTES = 255;

const askWalletBytes = (wallet) => {
  const text = String(wallet ?? '').trim().replace(/\+/g, '-').replace(/\//g, '_');
  if (!text) throw new RangeError('a request pointer needs an admin to reach');
  if (!/^[A-Za-z0-9_-]{48}$/.test(text)) {
    throw new RangeError('a request pointer needs the user-friendly address (UQ…), not the raw one');
  }
  const bytes = UNB64URL(text);
  if (bytes.length !== ASK_WALLET_BYTES) throw new RangeError(`an admin address is ${ASK_WALLET_BYTES} bytes, not ${bytes.length}`);
  return bytes;
};

export function encodeGroupAskToken({ groupId, wallet, name = null, ownerWallet = null, entryFee = null }) {
  const id = typeof groupId === 'string' ? unhex(groupId) : assertBytes('groupId', groupId);
  if (id.length !== ASK_ID_BYTES) throw new RangeError('a request pointer needs a group id');
  const walletBytes = askWalletBytes(wallet);
  const nameBytes = name ? encoder.encode(String(name)) : new Uint8Array(0);
  if (nameBytes.length > ASK_MAX_NAME_BYTES) throw new RangeError(`a room name of ${nameBytes.length} bytes does not fit a pointer`);
  const fee = groupEntryFeeIn(entryFee);
  if (fee === null) {
    const out = new Uint8Array(ASK_HEAD_BYTES + nameBytes.length);
    out[0] = 1;
    out.set(id, 1);
    out.set(walletBytes, 1 + ASK_ID_BYTES);
    out[ASK_HEAD_BYTES - 1] = nameBytes.length;
    out.set(nameBytes, ASK_HEAD_BYTES);
    return `${GROUP_ASK_PREFIX}${B64URL(out)}`;
  }
  if (!ownerWallet) throw new RangeError('a priced request pointer needs the owner\'s wallet');
  const ownerBytes = askWalletBytes(ownerWallet);
  const out = new Uint8Array(ASK_HEAD2_BYTES + nameBytes.length);
  out[0] = 2;
  out.set(id, 1);
  out.set(walletBytes, 1 + ASK_ID_BYTES);
  out.set(ownerBytes, 1 + ASK_ID_BYTES + ASK_WALLET_BYTES);
  let feeLeft = BigInt(fee);
  for (let i = ASK_FEE_BYTES - 1; i >= 0; i -= 1) { out[1 + ASK_ID_BYTES + ASK_WALLET_BYTES + ASK_WALLET_BYTES + i] = Number(feeLeft & 0xffn); feeLeft >>= 8n; }
  out[ASK_HEAD2_BYTES - 1] = nameBytes.length;
  out.set(nameBytes, ASK_HEAD2_BYTES);
  return `${GROUP_ASK_PREFIX}${B64URL(out)}`;
}

function crc16Xmodem(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

function isFriendlyAddressBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== ASK_WALLET_BYTES) return false;
  if (![0x11, 0x51, 0x91, 0xd1].includes(bytes[0])) return false;
  if (bytes[1] !== 0x00 && bytes[1] !== 0xff) return false;
  return crc16Xmodem(bytes.subarray(0, 34)) === ((bytes[34] << 8) | bytes[35]);
}

export function parseGroupAskToken(text) {
  const value = String(text ?? '').trim();
  if (!value.startsWith(GROUP_ASK_PREFIX)) return null;
  try {
    const bytes = UNB64URL(value.slice(GROUP_ASK_PREFIX.length));
    if (bytes.length < ASK_HEAD_BYTES) return null;
    if (bytes[0] === 1) {
      const nameLength = bytes[ASK_HEAD_BYTES - 1];
      if (bytes.length !== ASK_HEAD_BYTES + nameLength) return null;
      const walletBytes = bytes.subarray(1 + ASK_ID_BYTES, 1 + ASK_ID_BYTES + ASK_WALLET_BYTES);
      return {
        groupId: hex(bytes.subarray(1, 1 + ASK_ID_BYTES)),
        wallet: B64URL(walletBytes),
        name: nameLength > 0 ? groupNameIn(decoder.decode(bytes.subarray(ASK_HEAD_BYTES))) : null,
      };
    }
    if (bytes[0] !== 2 || bytes.length < ASK_HEAD2_BYTES) return null;
    const nameLength = bytes[ASK_HEAD2_BYTES - 1];
    if (bytes.length !== ASK_HEAD2_BYTES + nameLength) return null;
    const feeAt = 1 + ASK_ID_BYTES + ASK_WALLET_BYTES + ASK_WALLET_BYTES;
    let fee = 0n;
    for (let i = 0; i < ASK_FEE_BYTES; i += 1) fee = (fee << 8n) | BigInt(bytes[feeAt + i]);
    const entryFee = groupEntryFeeIn(fee);
    if (entryFee === null) return null;
    const walletBytes = bytes.subarray(1 + ASK_ID_BYTES, 1 + ASK_ID_BYTES + ASK_WALLET_BYTES);
    const ownerBytes = bytes.subarray(1 + ASK_ID_BYTES + ASK_WALLET_BYTES, feeAt);
    if (!isFriendlyAddressBytes(walletBytes) || !isFriendlyAddressBytes(ownerBytes)) return null;
    return {
      groupId: hex(bytes.subarray(1, 1 + ASK_ID_BYTES)),
      wallet: B64URL(bytes.subarray(1 + ASK_ID_BYTES, 1 + ASK_ID_BYTES + ASK_WALLET_BYTES)),
      name: nameLength > 0 ? groupNameIn(decoder.decode(bytes.subarray(ASK_HEAD2_BYTES))) : null,
      ownerWallet: B64URL(bytes.subarray(1 + ASK_ID_BYTES + ASK_WALLET_BYTES, feeAt)),
      entryFee,
    };
  } catch {
    return null;
  }
}

export const GROUP_ASK_LINK_PATH = 'join';
export function groupAskLink(origin, token) {
  const value = String(token ?? '');
  if (!value.startsWith(GROUP_ASK_PREFIX)) throw new RangeError('not a request pointer');
  return `${String(origin ?? '').replace(/\/+$/, '')}/${GROUP_ASK_LINK_PATH}/${value.slice(GROUP_ASK_PREFIX.length)}`;
}

export function parseGroupAskLink(url) {
  const text = String(url ?? '');
  const path = text.includes('://') ? text.slice(text.indexOf('://') + 3).replace(/^[^/]*/, '') : text;
  const match = new RegExp(`^/${GROUP_ASK_LINK_PATH}/([A-Za-z0-9_-]{8,4096})/?$`).exec(path.split('?')[0].split('#')[0]);
  if (!match) return null;
  return parseGroupAskToken(`${GROUP_ASK_PREFIX}${match[1]}`);
}

export const GROUP_JOIN_PREFIX = 'platho.group.join.v1:';
export function encodeGroupJoinToken({ groupId, groupKey, wallet, keyId, name = null, x25519PublicKey = null, mlKem768PublicKey = null, signature = null, heldGeneration = null, heldKey = null, heldEpoch = null, unjudged = null }) {
  const payload = encodeJson({
    v: 1,
    g: typeof groupId === 'string' ? groupId : hex(groupId),
    k: hex(groupKey),
    w: String(wallet ?? ''),
    i: String(keyId ?? ''),
    ...(name ? { t: String(name) } : {}),
    ...(x25519PublicKey ? { x: hex(x25519PublicKey) } : {}),
    ...(mlKem768PublicKey ? { m: hex(mlKem768PublicKey) } : {}),
    ...(signature instanceof Uint8Array && signature.length === 64 ? { s: hex(signature) } : {}),
    ...(Number.isSafeInteger(heldGeneration) && heldGeneration >= 0 ? { h: heldGeneration } : {}),
    ...(typeof heldKey === 'string' && /^[0-9a-f]{32}$/.test(heldKey) && Number.isSafeInteger(heldEpoch) && heldEpoch >= 0 ? { f: heldKey, e: heldEpoch } : {}),
    ...(Array.isArray(unjudged) && unjudged.some((d) => /^[0-9a-f]{16}$/.test(String(d))) ? { u: unjudged.filter((d) => /^[0-9a-f]{16}$/.test(String(d))).slice(0, 8) } : {}),
  });
  return `${GROUP_JOIN_PREFIX}${B64URL(payload)}`;
}
export function parseGroupJoinToken(text) {
  const value = String(text ?? '').trim();
  if (!value.startsWith(GROUP_JOIN_PREFIX)) return null;
  try {
    const decoded = decodeJson(UNB64URL(value.slice(GROUP_JOIN_PREFIX.length)));
    if (Number(decoded?.v) !== 1) return null;
    if (typeof decoded.g !== 'string' || typeof decoded.k !== 'string') return null;
    return {
      groupId: decoded.g,
      groupKey: unhex(decoded.k),
      wallet: decoded.w ? String(decoded.w) : null,
      keyId: decoded.i ? String(decoded.i) : null,
      name: groupNameIn(decoded.t),
      x25519PublicKey: decoded.x ? unhex(decoded.x) : null,
      mlKem768PublicKey: decoded.m ? unhex(decoded.m) : null,
      ...(typeof decoded.s === 'string' && /^[0-9a-f]{128}$/i.test(decoded.s) ? { signature: unhex(decoded.s) } : {}),
      ...(Number.isSafeInteger(decoded.h) && decoded.h >= 0 ? { heldGeneration: decoded.h } : {}),
      ...(typeof decoded.f === 'string' && /^[0-9a-f]{32}$/.test(decoded.f) && Number.isSafeInteger(decoded.e) && decoded.e >= 0 ? { heldKey: decoded.f, heldEpoch: decoded.e } : {}),
      ...(Array.isArray(decoded.u) ? { unjudged: decoded.u.filter((d) => typeof d === 'string' && /^[0-9a-f]{16}$/.test(d)).slice(0, 8) } : {}),
    };
  } catch {
    return null;
  }
}

export function parseGroupInviteToken(text) {
  const value = String(text ?? '').trim();
  if (!value.startsWith(GROUP_INVITE_PREFIX)) return null;
  try {
    const decoded = decodeJson(UNB64URL(value.slice(GROUP_INVITE_PREFIX.length)));
    if (Number(decoded?.v) !== 1) return null;
    if (typeof decoded.g !== 'string' || typeof decoded.k !== 'string') return null;
    return {
      groupId: decoded.g,
      key: decoded.k,
      epoch: Number(decoded.e),
      generation: Number(decoded.n),
      name: groupNameIn(decoded.t),
      inviter: decoded.i ?? null,
      admins: Array.isArray(decoded.m) ? decoded.m.slice(0, 32).map((a) => String(a).toLowerCase()).filter((a) => /^[0-9a-f]{64}$/.test(a)) : [],
      rosterKey: typeof decoded.r === 'string' ? decoded.r : null,
      snapshot: decoded.p && typeof decoded.p === 'object'
        ? {
          epoch: Number(decoded.p.e), generation: Number(decoded.p.g), admin: String(decoded.p.a),
          seq: Number(decoded.p.s), parts: Number(decoded.p.n),
        }
        : null,
      admitted: decoded.a === 1,
      chain: Array.isArray(decoded.c)
        ? decoded.c.slice(0, 8).filter((link) => Array.isArray(link) && Number.isInteger(Number(link[0])) && /^[0-9a-f]{64}$/i.test(String(link[1])) && Number.isInteger(Number(link[2])))
          .map((link) => ({ generation: Number(link[0]), key: String(link[1]).toLowerCase(), epoch: Number(link[2]) }))
        : [],
      at: Number.isSafeInteger(decoded.w) && decoded.w > 0 ? decoded.w : 0,
      refused: Array.isArray(decoded.x) ? decoded.x.filter((d) => typeof d === 'string' && /^[0-9a-f]{16}$/.test(d)).slice(0, 8) : [],
      for: typeof decoded.f === 'string' && /^[0-9a-f]{64}$/i.test(decoded.f) ? decoded.f.toLowerCase() : null,
      ...ownerSealIn(decoded.os),
      root: groupRootIn(decoded.ro),
    };
  } catch {
    return null;
  }
}

export function groupRekeyEnvelopeBytes(memberCount) {
  const n = Number(memberCount);
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`memberCount out of range: ${memberCount}`);
  return 44 + n * GROUP_REKEY_ENTRY_BYTES;
}
