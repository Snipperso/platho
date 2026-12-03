import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { code, sourceBlock } from './helpers/source';


const app = readFileSync('web/app.js', 'utf8');
const fn = (declaration: string) => sourceBlock(app, declaration);
const WALLET = 'wallet_address';
const NAME = 'platho_nft';
const walletOf = (fill: string) => `0:${fill.repeat(64)}`;

function binder() {
  const env: Record<string, any> = {
    isGroupThread: (thread: any) => thread?.group === true,
    isSavedMessagesThread: () => false,
    threadIdentityVariants: (thread: any) => thread?.identityVariants ?? [],
    RECIPIENT_IDENTITY_TYPES: { WALLET_ADDRESS: WALLET, PLATHO_NFT: NAME },
    rawWalletAddress: (value: string) => { if (!/^0:[0-9a-f]{64}$/i.test(String(value))) throw new Error('not a raw address'); return String(value).toLowerCase(); },
  };
  const names = Object.keys(env);
  const source = `${fn('function threadPrimaryWalletRaw(')}\n${fn('function threadCounterpartyWalletRaw(')}\n${fn('function groupJoinBoundToThread(')}\nreturn groupJoinBoundToThread;`;
  // eslint-disable-next-line no-new-func
  return new Function(...names, source)(...names.map((n) => env[n]));
}

const join = (wallet: string | null) => ({ groupId: 'room-1', groupKey: new Uint8Array(32).fill(7), wallet, keyId: null, signature: new Uint8Array(64) });

describe('a join token, bound to the conversation it came in', () => {
  it('GJB-01: a dialog that knows its wallet binds it; a token naming another wallet is nobody\'s', () => {
    const bind = binder();
    const dialog = { id: `dm:wallet_address:${encodeURIComponent(walletOf('a'))}`, convPeerKeyId: 'peer-a' };
    expect(bind(join(walletOf('a')), dialog)).toMatchObject({ wallet: walletOf('a'), keyId: 'peer-a' });
    expect(bind(join(null), dialog), 'a token that names no wallet takes the dialog\'s').toMatchObject({ wallet: walletOf('a') });
    expect(bind(join(walletOf('b')), dialog)).toBeNull();
    expect('signedWallet' in bind(join(walletOf('a')), dialog), 'nothing the token says about itself rides apart').toBe(false);
  });

  it('GJB-02: a first contact knows no wallet until its KeyShard read names it — and its requests are noted again then', () => {
    const bind = binder();
    const firstContact: any = { id: 'peer:abc', convPeerKeyId: 'peer-abc', identityVariants: [] };
    expect(bind(join(walletOf('c')), firstContact), 'MEASURED round 214: a carried request was taken as the key\'s own').toBeNull();
    firstContact.identity = { type: WALLET, value: walletOf('c') };
    firstContact.identityVariants = [firstContact.identity];
    expect(bind(join(walletOf('c')), firstContact)).toMatchObject({ wallet: walletOf('c'), keyId: 'peer-abc' });
    const resolve = code(fn('async function resolveInboundPeerWalletIdentity('));
    expect(resolve).toContain('refreshThreadIdentityFromVariants(thread, variants);');
    expect(resolve.indexOf('void renoteGroupJoinTokensOf(thread);'), 'noted again once the dialog knows whose it is')
      .toBeGreaterThan(resolve.indexOf('refreshThreadIdentityFromVariants(thread, variants);'));
    const renote = code(fn('async function renoteGroupJoinTokensOf('));
    expect(renote).toContain('await noteGroupJoinFromText(message.text, thread, Math.floor(Number(message.createdAtMs ?? 0) / 1000));');
  });

  it('GJB-03: a dialog named by a .ath binds the one wallet among its variants, and none when it holds two', () => {
    const bind = binder();
    const named = { id: 'dm:platho_nft:someone', convPeerKeyId: 'peer-d', identity: { type: NAME, value: 'someone.ath' },
      identityVariants: [{ type: NAME, value: 'someone.ath' }, { type: WALLET, value: walletOf('d') }] };
    expect(bind(join(walletOf('d')), named), 'MEASURED round 214: it vouched for no wallet').toMatchObject({ wallet: walletOf('d') });
    expect(bind(join(walletOf('e')), named)).toBeNull();
    const two = { ...named, identityVariants: [...named.identityVariants, { type: WALLET, value: walletOf('e') }] };
    expect(bind(join(walletOf('d')), two), 'two wallets: it vouches for neither').toBeNull();
  });

  it('GJB-05: opening the members card names a dialog that knows no wallet yet, and its requests are noted once it is', () => {
    const rescan = code(fn('async function rescanGroupJoinTokens('));
    expect(rescan).toContain('if (isAnonymousPeerThread(thread) && groupJoinNamingDue(thread.id)) queueInboundPeerIdentityResolution(thread);');
    const env: Record<string, any> = { groupJoinNamingAsked: new Map() };
    let clockMs = 1_000_000;
    const due = new Function('groupJoinNamingAsked', 'Date', `${fn('function groupJoinNamingDue(')}\nreturn groupJoinNamingDue;`)(env.groupJoinNamingAsked, { now: () => clockMs });
    expect(due('d'), 'the first time: at once').toBe(true);
    expect(due('d'), 'not again at once').toBe(false);
    clockMs += 61_000;
    expect(due('d'), 'a minute on').toBe(true);
    clockMs += 61_000;
    expect(due('d'), 'then two minutes').toBe(false);
    clockMs += 60_000;
    expect(due('d')).toBe(true);
    for (let i = 0; i < 12; i += 1) { clockMs += 3_600_000; due('d'); }
    clockMs += 3_599_000;
    expect(due('d'), 'never more than an hour apart').toBe(false);
    clockMs += 2_000;
    expect(due('d')).toBe(true);
  });

  it('GJB-06: the press reads its room before it judges the request — awake for the pass, and read clean by it, or it waits', () => {
    const press = code(fn('async function admitGroupCandidate('));
    expect(press).toContain('const readsBefore = runtime.readsClean(groupId);');
    expect(press.indexOf('if (groupSyncRunning) await groupSyncRunning.catch(() => {});')).toBeGreaterThan(-1);
    expect(press.indexOf('if (groupSyncRunning) await groupSyncRunning.catch(() => {});')).toBeLessThan(press.indexOf('const readsBefore = runtime.readsClean(groupId);'));
    expect(press).toContain('groupRoomsPressed.add(String(groupId));');
    expect(press).toContain('if (runtime.readsClean(groupId) === readsBefore) {');
    expect(press.indexOf('if (runtime.readsClean(groupId) === readsBefore) {')).toBeLessThan(press.indexOf("error.code = 'GROUP_REQUEST_GONE';"));
    expect(code(fn('function groupRoomsAwake('))).toContain('const awake = new Set(groupRoomsPressed);');
  });

  it('GJB-07: letting in again somebody whose leave waits, the press\'s figure carries the leave\'s writing down', () => {
    const press = code(fn('async function admitGroupCandidate('));
    expect(press).toContain('const writeDownPlan = leaving ? runtime.controlPlan(groupId, GROUP_KIND.REMOVE, { leave: true, groupKey: candidate.groupKey }) : null;');
    expect(press).toContain("...(writeDownPlan ? [groupCapsulesFinalCost(writeDownPlan, { groupId, lane: 'roster' })] : []),");
  });

  it('GJB-08: Leave catches the room up first, as far as it reads, and the leave goes out either way', () => {
    const press = code(fn('async function leaveGroupRoom('));
    const catchUp = 'try { await syncGroupsForSend(); } catch (error) { noteTonRpcRateLimit(error); } finally { groupRoomsPressed.delete(String(groupId)); }';
    expect(press).toContain('groupRoomsPressed.add(String(groupId));');
    expect(press.indexOf(catchUp), 'the catch-up').toBeGreaterThan(-1);
    expect(press.indexOf(catchUp)).toBeLessThan(press.indexOf('const updated = await runtime.leave(groupId);'));
    expect(press).not.toContain('readsClean');
    expect(press).not.toContain('GROUP_ROOM_BEHIND');
  });

  it('GJB-09: a room send of more than one message has its balance read inside the wallet lane, failing closed, and its refusals are said in the app words', () => {
    const start = app.indexOf('result = await sendPlathoWalletTransaction(wallet, { messages: [...(deploy ? [deploy] : []), ...wire] },');
    expect(start).toBeGreaterThan(0);
    const send = app.slice(start, app.indexOf('.catch((error) => finishGroupPartialSend(wallet, error));', start));
    expect(send).toContain('awaitOutcome: true, ...whole })');
    expect(app.slice(start - 400, start)).toContain('const whole = deploy || wire.length > 1 || route?.whole === true ? { requiredBalance: need } : {};');
    expect(app.slice(start, start + 2_400)).toContain('throw forgetUnlandedBroadcast(walletRefusalInAppWords(error));');
    const words = app.slice(app.indexOf('function walletRefusalInAppWords(error) {'), app.indexOf('function gramShortfallText(error) {'));
    expect(words).toContain("error.message = gramShortfallText(error);");
    expect(words).toContain("error.message = t('wallet.balanceUnreadNothingSent');");
    const groupWords = app.slice(app.indexOf('function groupWriteRefusalText('), app.indexOf('async function submitStakeAth('));
    expect(groupWords).toContain("if (error?.code === 'PLATHO_WALLET_BALANCE_UNREAD') return t('wallet.balanceUnreadNothingSent');");
    const sum = app.lastIndexOf('const need = values.reduce((sum, value) => sum + value, 0n) + (deploy ? BigInt(deploy.amount) : 0n)', start);
    expect(sum).toBeGreaterThan(0);
    expect(start - sum).toBeLessThan(2_200);
    const refusal = app.slice(app.indexOf('function refusalTextFor(error) {'), app.indexOf('function errorTextForPerson(error) {'));
    expect(refusal).toContain("if (error?.code === 'PLATHO_WALLET_BALANCE_UNREAD') return t('wallet.balanceUnreadNothingSent');");
  });

  it('GJB-04: the press asks the chain about the payment as the dialog opens, and repaints what it says', () => {
    const press = code(fn('async function admitGroupCandidate('));
    expect(press).toContain('runtime.checkEntryPayment(groupId, candidate.groupKey)');
    expect(press).toContain('repaintActiveActionDialogPrices();');
    expect(press).toContain("const unpaid = () => (priced && !paidNow ? t('group.admitUnpaid') : '');");
    expect(press.indexOf('try { await syncGroupsForSend(); } catch (error) { noteTonRpcRateLimit(error); }'), 'caught up before the check').toBeGreaterThan(-1);
    expect(press.indexOf('try { await syncGroupsForSend(); } catch (error) { noteTonRpcRateLimit(error); }')).toBeLessThan(press.indexOf("error.code = 'GROUP_REQUEST_GONE';"));
    expect(press).toContain('if (!(runtime.get(groupId)?.candidates ?? []).some((c) => bytesToHex(c.groupKey) === keyOf)) {');
    expect(press).toContain("error.code = 'GROUP_REQUEST_GONE';");
    expect(code(fn('function groupWriteRefusalText('))).toContain("if (error?.code === 'GROUP_REQUEST_GONE') return t('group.requestGone');");
    expect(press.indexOf('const paidAfter = await runtime.checkEntryPayment(groupId, candidate.groupKey).catch(() => null);'), 'after the catch-up')
      .toBeGreaterThan(press.indexOf('try { await syncGroupsForSend(); } catch (error) { noteTonRpcRateLimit(error); }'));
    expect(press).toContain("if (!paidAfter) { const error = new Error('the entry fee is not paid'); error.code = 'GROUP_ENTRY_UNPAID'; throw error; }");
    expect(code(fn('function groupWriteRefusalText('))).toContain("if (error?.code === 'GROUP_ENTRY_UNPAID') return t('group.admitUnpaid');");
  });
});
