import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createGroupRuntime } from '../web/group-runtime.mjs';
import { createGroupReadLane, groupRowPayer } from '../web/group-lane-read.mjs';
import { feeVaultAddress, feeVaultCodeBoc } from '../web/shard-address.mjs';
import { createMemoryGroupRecordStore } from '../web/group-record-store.mjs';
import { parseCapsulePublishBody, convFrameCommitOfParsed } from '../web/conv-lane-read.mjs';
import { addrKey } from '../web/shard-discovery.mjs';
import { parseBocBase64 } from '../web/pwa-contract-transactions.mjs';
import { groupRecoveryEntry, groupsRecoverySecret } from '../web/group-store.mjs';
import { decodeGroupPayload, encodeGroupText, groupCapsulePlan, GROUP_KIND } from '../web/group-protocol.mjs';
import {
  decodeReplyBlockContent, encodeReplyBlockContent, REPLY_AUTHOR_MAX_BYTES, REPLY_ENTRY_ID_MAX_BYTES, REPLY_SNIPPET_MAX_BYTES,
} from '../web/capsule-part-policy.mjs';
import { publicGroupMember } from '../web/public-group-protocol.mjs';
import { truncateUtf8ToBytes } from '../web/capsule-part-policy.mjs';
import { x25519 } from '../web/vendor/@noble/curves/ed25519.js';
import { ml_kem768 } from '../web/vendor/@noble/post-quantum/ml-kem.js';
import { code, sourceBlock } from './helpers/source';


const app = readFileSync('web/app.js', 'utf8');
const fn = (start: string) => sourceBlock(app, start);
const lift = (env: Record<string, any>, sources: string[], exported: string) => {
  const names = Object.keys(env);
  // eslint-disable-next-line no-new-func
  return new Function(...names, [...sources, `return ${exported};`].join(String.fromCharCode(10)))(...names.map((n) => env[n]));
};
const utf8 = (text: string) => new TextEncoder().encode(text).length;
const WRITER = 'ab'.repeat(32);
const STREAM = 'cd'.repeat(16);
const PUBLIC_REF = `s-${'ab'.repeat(8)}.${STREAM}`;

describe('a room row\'s reply anchor', () => {
  const groupRowReplyRef = lift({}, [fn('function groupRowReplyRef(')], 'groupRowReplyRef');

  it('GRSP-01: both key shapes are cut to an id a reply block carries, the same on every reader; anything else has none', () => {
    expect(groupRowReplyRef(`stream:${WRITER}:${STREAM}`), 'a stranger\'s row under the same stream id is not this one').toBe(PUBLIC_REF);
    expect(groupRowReplyRef(`stream:${'ef'.repeat(32)}:${STREAM}`)).not.toBe(PUBLIC_REF);
    expect(groupRowReplyRef(`20405.18.${WRITER}.12`)).toBe(`20405.18.${'ab'.repeat(8)}.12`);
    const longest = groupRowReplyRef(`${'9'.repeat(10)}.${'9'.repeat(10)}.${WRITER}.${'9'.repeat(12)}`);
    for (const ref of [PUBLIC_REF, longest]) {
      expect(ref.length).toBeLessThanOrEqual(REPLY_ENTRY_ID_MAX_BYTES);
      expect(decodeReplyBlockContent(encodeReplyBlockContent({ refEntryId: ref, author: 'a', snippet: 'b' }))?.refEntryId, 'through the block codec as it was').toBe(ref);
    }
    for (const key of ['', 'local.1700000000000', `20405.18.self.12`, `stream:${WRITER}:${STREAM}x`, `stream:${WRITER.toUpperCase()}:${STREAM}`]) {
      expect(groupRowReplyRef(key), key).toBeNull();
    }
  });

  it('GRSP-02: a confirmed row is anchored, a room echo still sending or a failed send is not; a private message keeps its entry id', () => {
    const messageRowReplyRef = lift({ messageStatusKey: (message: any) => message.status ?? '' },
      [fn('function groupRowReplyRef('), fn('function messageRowReplyRef(')], 'messageRowReplyRef');
    const key = `stream:${WRITER}:${STREAM}`;
    expect(messageRowReplyRef({ type: 'in', groupChainKey: key })).toBe(PUBLIC_REF);
    expect(messageRowReplyRef({ type: 'out', groupChainKey: key, status: 'sent' })).toBe(PUBLIC_REF);
    expect(messageRowReplyRef({ type: 'out', groupChainKey: key, status: 'sending' }), 'its key may yet be taken back').toBeNull();
    expect(messageRowReplyRef({ type: 'out', groupChainKey: key, status: 'failed' })).toBeNull();
    expect(messageRowReplyRef({ type: 'out', chainEntryId: 7 })).toBe('7');
    expect(messageRowReplyRef({ type: 'out', chainEntryId: 0 })).toBe('0');
    expect(messageRowReplyRef({ type: 'out', chainEntryId: 7, status: 'failed' }), 'a failed send offers no anchor').toBeNull();
    expect(messageRowReplyRef({ type: 'in' })).toBeNull();
    const build = code(app.slice(app.indexOf('const buildMessageRow = '), app.indexOf('// THE STRIP AS A KEYED LIST')));
    expect(build).toContain('const replyRef = messageRowReplyRef(message);');
    expect(build).toContain('if (replyRef !== null) row.dataset.entryId = replyRef;');
    expect(code(fn('function privateMessageRenderSignature('))).toContain("messageRowReplyRef(message) ?? '',");
  });
});

describe('a room row\'s quote', () => {
  const env = { encodeReplyBlockContent, decodeReplyBlockContent, REPLY_ENTRY_ID_MAX_BYTES };
  const groupReplyBlockIn = lift(env, [fn('function groupReplyBlockIn(')], 'groupReplyBlockIn');
  const groupRowContentFields = lift(env, [fn('function groupReplyBlockIn('), fn('function groupRowContentFields(')], 'groupRowContentFields');

  it('GRSP-03: bounded as every reader bounds a reply block; a row without one is its text alone', () => {
    const reply = groupReplyBlockIn({ refEntryId: `s-${STREAM}`, author: 'x'.repeat(500), snippet: 'y'.repeat(2_000_000) });
    expect(reply.type).toBe('reply');
    expect(reply.refEntryId).toBe(`s-${STREAM}`);
    expect(utf8(reply.author)).toBeLessThanOrEqual(REPLY_AUTHOR_MAX_BYTES);
    expect(utf8(reply.snippet)).toBeLessThanOrEqual(REPLY_SNIPPET_MAX_BYTES);
    for (const bad of [null, 'text', 7, {}, { refEntryId: '' }, { refEntryId: 'two words' }, { refEntryId: '"]' }, { refEntryId: 'z'.repeat(81) }]) {
      expect(groupReplyBlockIn(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(groupReplyBlockIn({ refEntryId: `s-${STREAM}`, author: {}, snippet: 7 }), 'MEASURED before: "[object Object]"')
      .toEqual({ type: 'reply', refEntryId: `s-${STREAM}`, author: '', snippet: '' });
    const started = performance.now();
    expect(groupReplyBlockIn({ refEntryId: '9'.repeat(2_000_000), author: 'a', snippet: 'b' })).toBeNull();
    expect(performance.now() - started, 'MEASURED before: a BigInt of two million digits, 453 ms').toBeLessThan(50);
    expect(groupRowContentFields('hi', null)).toEqual({ text: 'hi' });
    expect(groupRowContentFields('hi', { refEntryId: '"]' }), 'a quote that does not parse is dropped, the words stay').toEqual({ text: 'hi' });
    expect(groupRowContentFields('hi', { refEntryId: `s-${STREAM}`, author: 'carol', snippet: 'question' })).toEqual({
      text: 'hi',
      blocks: [{ type: 'reply', refEntryId: `s-${STREAM}`, author: 'carol', snippet: 'question' }, { type: 'text', text: 'hi' }],
    });
  });

  it('GRSP-04: a private room carries the quote in its row, and the second device of the wallet reads it back', async () => {
    const bytes = (fill: number, length = 32) => new Uint8Array(length).fill(fill);
    const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
    const kem = ml_kem768.keygen(new Uint8Array(64).fill(0x71));
    const xSecret = bytes(0x71 ^ 0x5a);
    const owner = {
      vaultSeed: bytes(0x71), wallet: `0:${'71'.repeat(32)}`, keyId: 'key-71', name: 'member-71',
      x25519SecretKey: xSecret, x25519PublicKey: x25519.getPublicKey(xSecret), mlKem768SecretKey: kem.secretKey, mlKem768PublicKey: kem.publicKey,
    };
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
    const deviceFor = () => createGroupRuntime({
      store: createMemoryGroupRecordStore(), identity: owner, send,
      vaultRouting: async () => ({ vaultAddress: `0:${'aa'.repeat(32)}`, feeDue: 10_000_000n }),
      readMessagesWithSource, readStates, lane: createGroupReadLane({ readMessagesWithSource, readRecordPage, nowSec: () => chain.clock }),
      publishValue: 19_100_000n, now: () => chain.clock,
      random: (n: number) => { const out = new Uint8Array(n); globalThis.crypto.getRandomValues(out); return out; },
    });
    const A = deviceFor();
    const room = await A.create({ name: 'test room' });
    const id = hex(room.groupId);
    chain.clock += 12;
    const replyTo = { refEntryId: `20405.18.${'ab'.repeat(8)}.3`, author: 'carol', snippet: 'question' };
    await A.say(id, 'answer', { replyTo });
    await A.say(id, 'plain');
    const B = deviceFor();
    await B.adopt(groupsRecoverySecret(groupRecoveryEntry(A.get(id))));
    const rows: any[] = [];
    for (let i = 0; i < 3; i += 1) {
      chain.clock += 12;
      // eslint-disable-next-line no-await-in-loop
      await B.sync({ deliver: async (entry: any) => { rows.push(...(entry.messages ?? [])); return true; } });
    }
    const answer = rows.find((row) => row.payload?.text === 'answer');
    const plain = rows.find((row) => row.payload?.text === 'plain');
    expect(answer?.payload?.replyTo).toEqual(replyTo);
    expect(plain?.payload?.replyTo ?? null, 'a row without a quote carries none').toBeNull();
    expect(groupRowContentFields(answer.payload.text, answer.payload.replyTo).blocks?.[0]).toEqual({ type: 'reply', ...replyTo });
    const old = decodeGroupPayload(GROUP_KIND.TEXT, encodeGroupText({ text: 'answer', replyTo, sentAt: 1 }));
    expect(old.text).toBe('answer');
  }, 30_000);
});

describe('the composer, the folds and the line under a room row', () => {
  it('GRSP-05: the name opens the profile of the row\'s writer: a public row\'s wallet, a private member\'s as the roster names it', () => {
    const memberKey = new Uint8Array(32).fill(0xab);
    const record = { members: [{ groupKey: memberKey, wallet: '0:member' }, { groupKey: new Uint8Array(32).fill(0xcd) }] };
    const env = { groupRuntimeInstance: { get: (id: string) => (id === 'g' ? record : null) }, groupIdOfThread: (thread: any) => thread.groupId };
    const groupRowSenderWallet = lift(env, [
      fn('function messageSenderLabel('), fn('function groupMessageSenderKey('),
      'const groupMemberWalletsByRecord = new WeakMap();', fn('function groupRowSenderWallet('),
    ], 'groupRowSenderWallet');
    const thread = { groupId: 'g' };
    const publicRow = { type: 'in', senderLabel: 'carol', groupChainKey: `stream:${WRITER}:${STREAM}`, groupPublic: { senderWallet: '0:writer' } };
    expect(groupRowSenderWallet(thread, publicRow)).toBe('0:writer');
    expect(groupRowSenderWallet(thread, { type: 'in', senderLabel: 'dave', groupChainKey: `20405.18.${'ab'.repeat(32)}.4` })).toBe('0:member');
    expect(groupRowSenderWallet(thread, { type: 'in', senderLabel: 'cdcdcd...', groupChainKey: `20405.18.${'cd'.repeat(32)}.4` }), 'a member the roster names no wallet for').toBeNull();
    expect(groupRowSenderWallet(thread, { type: 'in', senderLabel: 'x', groupChainKey: `20405.18.${'ef'.repeat(32)}.4` }), 'a writer not on the roster').toBeNull();
    expect(groupRowSenderWallet(thread, { ...publicRow, type: 'out' }), 'an own row').toBeNull();
    expect(groupRowSenderWallet(thread, { type: 'in', senderLabel: 'carol', chainEntryId: 3 }), 'a dialog\'s row').toBeNull();
    const strip = code(app.slice(app.indexOf('const buildMessageRow = '), app.indexOf('const stripDelta = reconcileKeyedRows(messageStrip, stripEntries);')));
    expect(strip).toContain("sender.className = 'message-meta-sender';");
    expect(strip).toContain('openProfileCardDialog({ wallet: senderWallet }).catch((error) => console.error(error));');
    expect(strip).toContain('meta.append(sender, document.createTextNode(metaText.slice(senderLabel.length)));');
    expect(strip).toContain('const senderWallet = showMeta ? groupRowSenderWallet(thread, message) : null;');
    expect(strip).toContain("sig: `${privateMessageRenderSignature(message, showMeta, groupStart)}|${senderWallet ?? ''}|${isReadOnly ? 'ro' : ''}`,");
    expect(strip).toContain("if (String(groupMessageSenderKey(next) ?? '') !== String(groupMessageSenderKey(message) ?? '')) return true;");
    expect(code(fn('async function deliverPrivateGroupPass('))).toContain('if (thread.readOnly !== wasReadOnly) added += 1;');
    expect(code(fn('async function deliverPublicGroupPass('))).toContain('if (thread.readOnly !== wasReadOnly) added += 1;');
    expect(app).toContain("attachSwipeToReply(messageStrip, '.message', beginPrivateReplyForRow, () => activeThread()?.readOnly !== true);");
    expect(strip).toContain('build: () => buildMessageRow(message, showMeta, groupStart, senderWallet),');
    expect(strip).toContain('sender.dataset.senderWallet = senderWallet;');
    expect(code(fn('function restoreDialogFocus('))).toContain('const names = target.dataset?.senderWallet ? messageStrip?.querySelectorAll(');
    const css = readFileSync('web/styles.css', 'utf8');
    const rule = (selector: string) => css.slice(css.indexOf(`${selector} {`), css.indexOf('}', css.indexOf(`${selector} {`)));
    expect(rule('.message-meta-sender'), 'a 24 px target').toContain('min-height: 24px;');
    expect(rule('.message-meta-sender'), 'a long name from the line\'s edge').toContain('text-align: start;');
    expect(rule('.message.out .message-reply-quote-author'), 'the own bubble\'s ink').toContain('color: inherit;');
    expect(rule('.message-reply-quote-author'), 'small text on the quote\'s tint').toContain('color: var(--accent-ink-tint, var(--accent-ink, var(--accent)));');
  });

  it('GRSP-05b: rows that came before the roster named their writer take the name, and the wallet, once it does', () => {
    const written: string[] = [];
    const env = {
      knownNameForWallet: (wallet: string) => (wallet === '0:proven' ? 'dave.ath' : null),
      shortAddress: (wallet: string) => `${wallet}...`,
      t: (key: string) => key,
      updateMessageInEncryptedHistory: async (_thread: any, message: any) => { written.push(message.groupChainKey); },
      console: { warn: () => {} },
    };
    const relabel = lift(env, [
      fn('function groupMessageSenderKey('), fn('function groupPersonLabel('),
      'const groupRosterLabelledFor = new WeakMap();', 'const groupMembersByKey = new WeakMap();', fn('function relabelGroupRowsByRoster('),
    ], 'relabelGroupRowsByRoster');
    const keyOf = (fill: number) => new Uint8Array(32).fill(fill);
    const hexOf = (fill: number) => fill.toString(16).padStart(2, '0').repeat(32);
    const row = (fill: number, seq: number, extra: any = {}) => ({ type: 'in', groupChainKey: `20405.18.${hexOf(fill)}.${seq}`, senderLabel: `${hexOf(fill).slice(0, 6)}\u2026`, ...extra });
    const thread = { messages: [row(0xc1, 1), row(0xc1, 2), row(0xd3, 1), row(0xee, 1), { ...row(0xc1, 3), type: 'out' }, row(0xd3, 2, { senderLabel: 'already named' })] };
    const before = { members: [] as any[] };
    expect(relabel(thread, before), 'nobody named yet').toBe(0);
    const named = { members: [{ groupKey: keyOf(0xc1), wallet: '0:proven', name: 'dave' }, { groupKey: keyOf(0xd3), wallet: '0:other', name: 'erin' }] };
    expect(relabel(thread, named)).toBe(3);
    expect(thread.messages.map((m: any) => m.senderLabel)).toEqual(['dave.ath', 'dave.ath', 'erin \u00b7 0:other...', `${hexOf(0xee).slice(0, 6)}\u2026`, `${hexOf(0xc1).slice(0, 6)}\u2026`, 'already named']);
    expect(written.length, 'their stored copies too').toBe(3);
    expect(relabel(thread, named), 'the same roster and the same rows: nothing to walk').toBe(0);
    let lookups = 0;
    const counting = lift({ ...env, knownNameForWallet: (wallet: string) => { lookups += 1; return env.knownNameForWallet(wallet); } }, [
      fn('function groupMessageSenderKey('), fn('function groupPersonLabel('),
      'const groupRosterLabelledFor = new WeakMap();', 'const groupMembersByKey = new WeakMap();', fn('function relabelGroupRowsByRoster('),
    ], 'relabelGroupRowsByRoster');
    const busy = { messages: Array.from({ length: 500 }, (_, i) => ({ ...row(0xc1, i), senderLabel: 'dave.ath' })) };
    counting(busy, named);
    busy.messages.push(row(0xc1, 999, { senderLabel: 'dave.ath' }));
    counting(busy, named);
    expect(lookups, 'MEASURED before: one lookup per writer on every pass that brought a row').toBe(0);
    const pass = code(fn('async function deliverPrivateGroupPass('));
    expect(pass.indexOf('added += relabelGroupRowsByRoster(thread, pass.record);')).toBeGreaterThan(pass.indexOf('added = await applyGroupMessagesToThread('));
    expect(pass.indexOf('added += relabelGroupRowsByRoster(thread, pass.record);')).toBeGreaterThan(pass.indexOf('added += dropGroupMessagesByChainKey(thread, pass.hiddenNow ?? []);'));
  });

  it('GRSP-06: a reply names a room row\'s writer, not the room, and quotes an invite as its card, never as its token', () => {
    const drafts: any[] = [];
    const rowMessage = new Map<any, any>();
    const env = {
      threads: [{ id: 'room', name: 'the room' }, { id: 'dm', name: 'LBL-PRIVATE', shared: 'fernwick.ath' },
        { id: 'peer:ab12cd', name: 'Mom-cleared', shared: '' }, { id: 'labelled', name: 'LBL-PRIVATE', localLabel: 'LBL-PRIVATE', shared: '' },
        { id: 'left', name: 'the old room', readOnly: true }],
      activeThreadId: 'room',
      messageForRow: (row: any) => rowMessage.get(row) ?? null,
      setPrivateReplyDraft: (draft: any) => drafts.push(draft),
      publicAuthorLabel: () => 'me',
      plathoWallet: { address: '0:me' },
      groupTokenPreviewText: (message: any) => (message.text === 'TOKEN' ? 'Invitation to the room' : ''),
      replySnippetFromContent: (message: any) => message.text,
      groupRowSharedAuthor: () => 'dave',
      threadSharedLabel: (thread: any) => thread.shared ?? '',
      replyAuthorFitted: (label: string) => label,
      peerLabelFromThreadId: (id: string) => `Anonymous ${id.slice(5)}`,
    };
    const begin = (activeThreadId: string, message: any) => {
      const row = { dataset: { entryId: 'ref-1' } };
      rowMessage.set(row, message);
      lift({ ...env, activeThreadId }, [fn('function messageSenderLabel('), fn('function beginPrivateReplyForRow(')], 'beginPrivateReplyForRow')(row);
      return drafts.at(-1);
    };
    expect(begin('room', { type: 'in', senderLabel: 'LBL-PRIVATE', groupChainKey: 'k', text: 'question' }), 'the shared name, not the label on the screen')
      .toEqual({ refEntryId: 'ref-1', author: 'dave', snippet: 'question' });
    expect(begin('dm', { type: 'in', text: 'hello' }).author, 'MEASURED before (1.5.28): the local label, sent to the peer').toBe('fernwick.ath');
    expect(begin('room', { type: 'out', text: 'mine' }).author).toBe('me');
    expect(begin('peer:ab12cd', { type: 'in', text: 'x' }).author, 'named from its id: a cleared local name stays in thread.name').toBe('Anonymous ab12cd');
    const count = drafts.length;
    begin('left', { type: 'in', text: 'x' });
    expect(drafts.length, 'a room left: its composer is hidden, no strip is made').toBe(count);
    expect(code(app.slice(app.indexOf('const buildMessageRow = '), app.indexOf('// THE STRIP AS A KEYED LIST')))).toContain('if (!isReadOnly) appendRowReplyButton(row, beginPrivateReplyForRow);');
    expect(begin('labelled', { type: 'in', text: 'x' }).author, 'never the local label').toBe('Message');
    expect(begin('dm', { type: 'in', text: 'TOKEN' }).snippet).toBe('Invitation to the room');
  });

  it('GRSP-06b: a quote\'s author is a name anybody may read, never this device\'s own name for the writer, and fits the block', () => {
    const verified: Record<string, any> = { 'key:0:proven': { verifiedUsername: 'dave.ath' } };
    const keyHex = (fill: number) => fill.toString(16).padStart(2, '0').repeat(32);
    const privateRecord = { members: [
      { groupKey: new Uint8Array(32).fill(0xc1), wallet: '0:proven', name: 'dave' },
      { groupKey: new Uint8Array(32).fill(0xd3), wallet: '0:plainwallet', name: 'erin' },
      { groupKey: new Uint8Array(32).fill(0xe4), wallet: '0:longnamewallet', name: 'x'.repeat(40) + ' long-self-given-name' },
    ] };
    const publicRecord = { members: [{ groupKey: new Uint8Array(32).fill(0xaa), name: 'frank' }], known: {} };
    const env = {
      knownNameForWallet: () => 'LBL-PRIVATE',
      shortAddress: (wallet: string) => `${wallet.slice(0, 6)}...${wallet.slice(-4)}`,
      t: (key: string) => key,
      rawWalletAddress: (wallet: string) => wallet,
      channelProfileCacheKey: (wallet: string) => `key:${wallet}`,
      publicChannelProfileCache: verified,
      canonicalUsernameDisplay: (label: string) => label,
      groupIdOfThread: (thread: any) => thread.groupId,
      publicGroupRuntimeInstance: { get: (id: string) => (id === 'pub' ? publicRecord : null) },
      groupRuntimeInstance: { get: (id: string) => (id === 'priv' ? privateRecord : null) },
      publicGroupMember,
      hexToBytes: (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex')),
      REPLY_AUTHOR_MAX_BYTES,
      truncateUtf8ToBytes,
    };
    const sources = [fn('function groupMessageSenderKey('), fn('function groupPersonLabel('), fn('function provenUsernameForWallet('),
      fn('function groupRowSharedAuthor('), fn('function replyAuthorFitted(')];
    const author = lift(env, sources, '(thread, message) => replyAuthorFitted(groupRowSharedAuthor(thread, message))');
    const rowOf = (fill: number) => ({ type: 'in', senderLabel: 'LBL-PRIVATE', groupChainKey: `20405.18.${keyHex(fill)}.3` });
    const priv = { groupId: 'priv' };
    expect(author(priv, rowOf(0xc1)), 'a proven name').toBe('dave.ath');
    expect(author(priv, rowOf(0xd3)), 'the name given to the room, beside the address').toBe('erin \u00b7 0:plai...llet');
    expect(author(priv, rowOf(0xee)), 'a writer the roster does not name').toBe(`${keyHex(0xee).slice(0, 6)}\u2026`);
    const long = author(priv, rowOf(0xe4));
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(REPLY_AUTHOR_MAX_BYTES);
    expect(long.endsWith(' \u00b7 0:long...llet'), 'MEASURED before: the codec cut the address in half').toBe(true);
    expect(decodeReplyBlockContent(encodeReplyBlockContent({ refEntryId: 's-1', author: long, snippet: 'q' }))?.author, 'the codec leaves it whole').toBe(long);
    const pub = { groupId: 'pub' };
    expect(author(pub, { type: 'in', senderLabel: 'LBL-PRIVATE', groupChainKey: `stream:${keyHex(0xaa)}:${'cd'.repeat(16)}`, groupPublic: { senderWallet: '0:writerwallet' } }))
      .toBe('frank \u00b7 0:writ...llet');
    expect(author(pub, { type: 'in', senderLabel: 'LBL-PRIVATE', groupChainKey: `stream:${keyHex(0xbb)}:${'cd'.repeat(16)}`, groupPublic: { senderWallet: '0:proven' } }))
      .toBe('dave.ath');
    expect(author({ groupId: 'gone' }, { type: 'in', senderLabel: 'LBL-PRIVATE', groupChainKey: `stream:${keyHex(0xbb)}:${'cd'.repeat(16)}`, groupPublic: { senderWallet: '0:proven' } }),
      'MEASURED before: the key digits, with no runtime up').toBe('dave.ath');
    const shared = lift({
      primaryThreadIdentity: (thread: any) => thread?.displayIdentity ?? thread?.identity ?? null,
      threadIdentityVariants: () => [], preferredInboundIdentity: () => null, plathoUsernameIdentity: () => null, identityKey: (i: any) => i?.label,
      displayIdentityLabel: (identity: any) => identity.label,
    }, [fn('function threadAutomaticIdentity('), fn('function claimedThreadIdentityFromVariants('), fn('function threadSharedLabel(')], 'threadSharedLabel');
    expect(shared({ localLabel: 'LBL-PRIVATE', name: 'LBL-PRIVATE', identity: { label: 'UQpeer' } })).toBe('UQpeer');
    expect(shared({ localLabel: 'LBL-PRIVATE', displayIdentity: { label: 'fernwick.ath' } })).toBe('fernwick.ath');
    expect(shared({})).toBe('');
  });

  it('GRSP-07: the send carries the quote on both lanes and gives it back on a failure; both folds draw it; the public price counts it', () => {
    const send = code(fn('async function sendGroupMessageFromComposer('));
    expect(send.indexOf('const pressedReply = privateReplyDraft;'), 'read before anything is awaited').toBeLessThan(send.indexOf('await '));
    expect(send).toContain('const replyDraft = pressedReply ? { ...pressedReply } : null;');
    expect(send).toContain('const replyBlock = groupReplyBlockIn(replyDraft);');
    expect(send).toContain('...groupRowContentFields(text, replyTo),');
    expect(send).toMatch(/if \(composerDraftThreadId === thread\.id\) \{\s*messageInput\.value = '';\s*if \(pressedReply && privateReplyDraft === pressedReply\) setPrivateReplyDraft\(null\);\s*\} else \{/);
    expect(send, 'another conversation\'s draft is not wiped').not.toMatch(/\n\s*messageInput\.value = '';\n\s*\/\/ the words and the strip/);
    expect(send).toContain("text: String(stash.text ?? '').trim() === String(text ?? '').trim() ? '' : stash.text,");
    expect(send).toContain('const sent = await publicRuntime.say(groupId, text, { replyTo, onSealed: stampEcho });');
    expect(send).toContain('const sent = await runtime.say(groupId, text, { replyTo, onSealed: stampEcho });');
    expect(send).toContain('if (replyDraft && !privateReplyDraft) setPrivateReplyDraft(replyDraft);');
    expect(send).toContain('} else restoreUnsentGroupText(thread.id, text, replyDraft);');
    expect(code(fn('async function applyPublicGroupMessagesToThread('))).toContain("...groupRowContentFields(String(row.text ?? ''), row.replyTo),");
    expect(code(fn('async function applyGroupMessagesToThread('))).toContain("...groupRowContentFields(String(row.payload?.text ?? ''), row.payload?.replyTo),");
    const price = code(fn('function publicGroupComposerCostLine('));
    expect(price).toContain('const reply = groupReplyBlockIn(privateReplyDraft);');
    expect(price, 'priced over the words as the press sends them').toContain("{ type: 'text', text: String(text ?? '').trim() }");
    expect(price).toContain('encodeMessageDocumentBlocks(publicGroupDocumentBlocks(blocks))');
    expect(price).toContain('publicGroupChargeFor(blocks).nanotons');
    const plan = lift({ ...{ encodeReplyBlockContent, decodeReplyBlockContent, REPLY_ENTRY_ID_MAX_BYTES }, encodeGroupText, groupCapsulePlan, chainNowSec: () => 1_800_000_000, privateReplyDraft: null },
      [fn('function groupReplyBlockIn('), fn('function privateGroupComposerPlan(')], 'privateGroupComposerPlan');
    const roomQuote = { refEntryId: `20405.18.${'ab'.repeat(8)}.3`, author: 'carol', snippet: '"'.repeat(160) };
    for (const length of [1, 1500, 1700, 3400, 20_000]) {
      const words = 'w'.repeat(length);
      const sealed = groupCapsulePlan(encodeGroupText({ text: words, replyTo: roomQuote, sentAt: 1_800_000_000 }).length).parts.map((p: any) => p.sizeClass);
      expect(plan(words, roomQuote).map((p: any) => p.sizeClass), `${length} characters`).toEqual(sealed);
    }
    expect(code(fn('function refreshComposerCostStatus('))).toContain("privateComposerFinalCostLine(activeThread(), (isGroupThread(activeThread()) && privateGroupComposerPlan(messageInput?.value ?? '')) || privatePlan)");
    const drafts = new Map<string, any>();
    const restore = lift({ privateComposerDraftsByThread: drafts }, [fn('function restoreUnsentGroupText(')], 'restoreUnsentGroupText');
    const quote = { refEntryId: 's-1', author: 'carol', snippet: 'q' };
    restore('group:p', 'hello', quote);
    expect(drafts.get('group:p').reply).toEqual(quote);
    drafts.set('group:q', { text: '', reply: { refEntryId: 's-2', author: 'dave', snippet: 'r' } });
    restore('group:q', 'hello', quote);
    expect(drafts.get('group:q').reply.refEntryId).toBe('s-2');
  });
});

describe('a room row\'s author, as the chain says', () => {
  it('GRSP-08: a row is signed by the wallet that paid for it — its vault\'s envelope, or the wallet itself — and a source that proves no payer names nobody', async () => {
    const payer = `0:${'3a'.repeat(32)}`;
    const vault = await feeVaultAddress(feeVaultCodeBoc(), payer);
    expect(await groupRowPayer({ source: vault, payer }), 'from its payer\'s own vault').toBe(payer);
    expect(await groupRowPayer({ source: payer }), 'straight from the wallet').toBe(payer);
    expect(await groupRowPayer({ source: `0:${'5c'.repeat(32)}`, payer })).toBeNull();
    expect(await groupRowPayer({ payer })).toBeNull();
    const stranger = `0:${'5c'.repeat(32)}`;
    expect(await groupRowPayer({ copies: [{ source: stranger, payer }, { source: vault, payer }] }), 'past the refused copy').toBe(payer);
    expect(await groupRowPayer({ copies: [{ source: stranger, payer }, { source: `0:${'6d'.repeat(32)}`, payer }] }), 'none proves one').toBeNull();
  });

  it('GRSP-09: the payer rides from the shard\'s history to the row on screen; a seat naming another wallet, or none, wears the payer\'s (MEASURED round 208: a co-admin\'s key under the owner\'s wallet read as the owner)', () => {
    const conv = readFileSync('web/conv-lane.mjs', 'utf8');
    expect(conv).toContain('source: row?.source ?? null,');
    expect(conv).toContain('...(parsed.payer ? { payer: parsed.payer } : {}),');
    expect(readFileSync('web/conv-lane-read.mjs', 'utf8')).toContain('return { seq, header0, header1, body, sig, ...(envelope ? { payer: envelope.payer } : {}) };');
    const lane = readFileSync('web/group-lane-read.mjs', 'utf8');
    expect(lane).toContain('payer: await groupRowPayer(row) });');
    expect(lane).toContain('parts: message.parts, payload, roster: true, payer: message.payer ?? null,');
    expect(app).toContain('if (payer && !(member?.wallet && sameWalletAddress(member.wallet, payer))) return groupPersonLabel(payer, null, key);');
    expect(app).toContain("...(mine ? {} : { senderLabel: groupMemberLabel(record, row.senderGroupKey, row.payer) }),");
    expect(app).toContain("if (message.groupPayer) return String(message.groupPayer);");
    expect(readFileSync('web/conv-lane.mjs', 'utf8')).toContain('copies = same.sort(byLt).map(payerOf);');
    expect(app).toContain('if (payer === null) return groupPersonLabel(null, null, key);');
    expect(app).toContain("...(!mine && row.payer === null ? { groupPayerUnproven: true } : {}),");
    expect(app).toContain('if (message.groupPayerUnproven === true) return null;');
    expect(app).toContain("...(typeof message.groupPayer === 'string' && message.groupPayer ? { groupPayer: message.groupPayer } : {}),");
    expect(app).toContain('if (payer && !(member?.wallet && sameWalletAddress(member.wallet, payer))) return groupPersonLabel(payer, null, key || null, { shared: true });');
    expect(app).toContain('if (message.groupPayer || message.groupPayerUnproven === true) continue;');
  });
});
