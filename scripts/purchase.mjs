import { accessoryFromStorefront, accessoryTypes, KC } from '../dist/accessory.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, rename } from 'node:fs/promises';

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const VP = '85ad13f7-3d1b-5128-9eb2-7cd8ee0b5741';
const SKIN = 'e7c63390-eda7-46e0-bb7a-a6abdacd2433';
const PLATFORM = Buffer.from(JSON.stringify({ platformType: 'PC', platformOS: 'Windows', platformOSVersion: '10.0.19042.1.256.64bit', platformChipset: 'Unknown' })).toString('base64');
const unresolved = value => value && ['pending', 'unknown'].includes(value.state);
const accountKey = session => createHash('sha256').update(session.subject).digest('hex');
export class PurchaseError extends Error {}

// One outstanding order, persisted BEFORE sending. Never retry a purchase POST.
export function createPurchaseController({ getSession, journalFile, request = fetch, now = Date.now }) {
  let quote, busy = false, record;
  const ready = readFile(journalFile, 'utf8').then(text => {
    const value = JSON.parse(text);
    if (!value || value.schemaVersion !== 1 || !/^[a-f0-9]{64}$/.test(value.account) || !UUID.test(value.skinId) || !UUID.test(value.offerId) || !UUID.test(value.quoteId) || !UUID.test(value.xid) || !['pending', 'unknown', 'complete', 'failed'].includes(value.state) || value.orderId && !UUID.test(value.orderId)) throw new Error('Invalid purchase journal');
    if (value.itemTypeId !== undefined && value.itemTypeId !== SKIN && !Object.hasOwn(accessoryTypes, value.itemTypeId)) throw new Error('Invalid item type');
    record = value;
  }).catch(error => { if (error.code !== 'ENOENT') throw new PurchaseError('購入記録を読み取れません。安全のため購入を停止しました。'); });
  // Avoid an unhandled rejection before the first user action; actions still fail closed.
  ready.catch(() => {});

  async function save(value) {
    const file = await open(`${journalFile}.tmp`, 'w', 0o600);
    try { await file.writeFile(JSON.stringify(value)); await file.sync(); } finally { await file.close(); }
    await rename(`${journalFile}.tmp`, journalFile);
    record = value;
  }
  async function json(url, options = {}) {
    let response;
    try { response = await request(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(15000) }); }
    catch { throw new PurchaseError('Riotへの接続に失敗しました。'); }
    if (!response.ok) throw new PurchaseError(`Riotの購入APIが応答を拒否しました（HTTP ${response.status}）。`);
    try { return await response.json(); } catch { throw new PurchaseError('Riotの応答を確認できません。'); }
  }
  async function context(session) {
    if (!['na', 'eu', 'ap', 'kr'].includes(session.shard) || !UUID.test(session.subject)) throw new PurchaseError('接続先を確認できません。');
    const version = (await json('https://valorant-api.com/v1/version')).data?.riotClientVersion;
    if (typeof version !== 'string' || !/^release-\d+\.\d+-shipping-\d+-\d+$/.test(version)) throw new PurchaseError('ゲームのバージョンを確認できません。');
    return { base: `https://pd.${session.shard}.a.pvp.net`, headers: { Authorization: `Bearer ${session.accessToken}`, 'X-Riot-Entitlements-JWT': session.entitlement, 'X-Riot-ClientPlatform': PLATFORM, 'X-Riot-ClientVersion': version, 'Content-Type': 'application/json' } };
  }
  function stillSignedIn(session) {
    if (getSession() !== session) throw new PurchaseError('ログイン状態が変わったため購入を中止しました。');
  }
  async function owned(ctx, session, skinId, itemTypeId = SKIN) {
    const data = await json(`${ctx.base}/store/v1/entitlements/${session.subject}/${itemTypeId}`, { headers: ctx.headers });
    if (!Array.isArray(data.Entitlements) || data.Entitlements.some(item => !UUID.test(item?.ItemID))) throw new PurchaseError('所持アイテムを確認できません。');
    return data.Entitlements.some(item => item.ItemID.toLowerCase() === skinId);
  }
  async function inspect(session, skinId, price, mode = 'daily') {
    const ctx = await context(session);
    const store = await json(`${ctx.base}/store/v3/storefront/${session.subject}`, { method: 'POST', headers: ctx.headers, body: '{}' });
    if (mode === 'accessory') {
      let shop;
      try { shop = accessoryFromStorefront(store, session.shard); } catch { throw new PurchaseError('アクセサリーの商品情報を確認できません。'); }
      const offer = shop.offers.find(item => item.id === skinId);
      if (!offer || offer.price !== price || Date.parse(shop.expiresAt) - Date.parse(shop.fetchedAt) < 120000) throw new PurchaseError('商品または価格が変わったか、更新直前です。ショップを更新してください。');
      const wallet = await json(`${ctx.base}/store/v1/wallet/${session.subject}`, { headers: ctx.headers });
      const balance = wallet.Balances?.[KC];
      if (!Number.isSafeInteger(balance) || balance < price) throw new PurchaseError('KCが不足しているか、残高を確認できません。');
      if (await owned(ctx, session, skinId, offer.itemTypeId)) throw new PurchaseError('この商品は既に所持しています。');
      stillSignedIn(session);
      return { ctx, offerId: offer.offerId, itemTypeId: offer.itemTypeId, balance };
    }
    const panel = store.SkinsPanelLayout;
    const offers = panel?.SingleItemStoreOffers;
    if (!Number.isSafeInteger(panel?.SingleItemOffersRemainingDurationInSeconds) || panel.SingleItemOffersRemainingDurationInSeconds < 120 || !Array.isArray(offers) || offers.length > 4) throw new PurchaseError('ショップ更新直前、または商品情報を確認できないため購入できません。');
    const candidates = offers.filter(offer => offer?.Rewards?.some(reward => reward.ItemID?.toLowerCase() === skinId));
    const offer = candidates[0];
    if (candidates.length !== 1 || !UUID.test(offer?.OfferID) || offer.IsDirectPurchase !== true || !panel.SingleItemOffers?.includes(offer.OfferID) || !Array.isArray(offer.Rewards) || offer.Rewards.length !== 1 || offer.Rewards[0].ItemTypeID !== SKIN || offer.Rewards[0].Quantity !== 1 || !offer.Cost || Object.keys(offer.Cost).length !== 1 || !Number.isSafeInteger(offer.Cost[VP]) || offer.Cost[VP] <= 0 || offer.Cost[VP] !== price) throw new PurchaseError('商品または価格が変わりました。ショップを更新してください。');
    const wallet = await json(`${ctx.base}/store/v1/wallet/${session.subject}`, { headers: ctx.headers });
    const balance = wallet.Balances?.[VP];
    if (!Number.isSafeInteger(balance) || balance < 0) throw new PurchaseError('VP残高を確認できません。');
    if (balance < price) throw Object.assign(new PurchaseError(`VPが${price - balance}不足しています。`), { code: 'INSUFFICIENT_VP', balance, price });
    if (await owned(ctx, session, skinId)) throw new PurchaseError('このスキンは既に所持しています。');
    stillSignedIn(session);
    return { ctx, offerId: offer.OfferID, itemTypeId: SKIN, balance };
  }
  function result(value = record) {
    if (!value) return { state: 'idle' };
    const messages = {
      complete: '商品の購入完了、または所持を確認しました。',
      failed: 'Riot側で注文が成立しませんでした。VALORANTのゲーム内ストアで商品と残高を確認してください。',
      pending: '購入を処理中です。「購入結果を確認」で確認してください。',
      unknown: '購入結果を確認できません。二重購入を防ぐため再送信を停止しています。「購入結果を確認」を押してください。',
    };
    return { state: value.state, message: messages[value.state], ...(value.state === 'complete' && { item: value.skinId, mode: !value.itemTypeId || value.itemTypeId === SKIN ? 'daily' : 'accessory' }) };
  }
  async function run(action) {
    if (busy) throw new PurchaseError('購入処理中です。少し待ってから結果を確認してください。');
    busy = true;
    try { await ready; return await action(); } finally { busy = false; }
  }
  async function reconcile(session) {
    if (!record) return result();
    if (record.account !== accountKey(session)) {
      if (unresolved(record)) throw new PurchaseError('別アカウントの購入結果が未確認です。元のアカウントで結果を確認してください。');
      return result(null);
    }
    if (!unresolved(record)) return result();
    try {
      const ctx = await context(session);
      // Ownership is the outcome the user cares about. Check it independently
      // before trusting a failed or unavailable order status.
      if (await owned(ctx, session, record.skinId, record.itemTypeId)) {
        stillSignedIn(session);
        await save({ ...record, state: 'complete' });
      } else if (record.orderId) {
        const data = await json(`${ctx.base}/store/v1/order/${record.orderId}`, { headers: ctx.headers });
        if (data.OrderID !== record.orderId || !['ACCEPTED', 'COMPLETE', 'FAILED'].includes(data.Status)) throw new Error('Invalid order status');
        stillSignedIn(session);
        if (data.Status === 'FAILED') await save({ ...record, state: 'failed' });
      }
    } catch { /* Missing results must never authorize a second purchase. */ }
    stillSignedIn(session);
    return result();
  }
  return {
    get isBusy() { return busy; },
    quote(input) { return run(async () => {
      quote = undefined;
      const session = getSession();
      if (!input || !(Object.keys(input).sort().join(',') === 'expectedPrice,skinId' || Object.keys(input).sort().join(',') === 'expectedPrice,mode,skinId' && input.mode === 'accessory') || typeof input.skinId !== 'string' || !UUID.test(input.skinId) || !Number.isSafeInteger(input.expectedPrice) || input.expectedPrice <= 0) throw new PurchaseError('購入する商品と価格を確認してください。');
      if (unresolved(record)) throw new PurchaseError('前回の購入結果が未確認です。先に購入結果を確認してください。');
      const skinId = input.skinId.toLowerCase();
      const mode = input.mode ?? 'daily';
      const { offerId, itemTypeId, balance } = await inspect(session, skinId, input.expectedPrice, mode);
      quote = { quoteId: randomUUID(), session, skinId, offerId, itemTypeId, mode, price: input.expectedPrice, balance, expiresAt: now() + 60000 };
      return { quoteId: quote.quoteId, skinId, currency: mode === 'accessory' ? 'KC' : 'VP', price: quote.price, balance, expiresAt: new Date(quote.expiresAt).toISOString() };
    }); },
    confirm(input) { return run(async () => {
      const session = getSession();
      if (!input || Object.keys(input).join(',') !== 'quoteId' || !UUID.test(input.quoteId)) throw new PurchaseError('購入確認情報が不正です。');
      if (record?.quoteId === input.quoteId && record.account === accountKey(session)) return result();
      const selected = quote;
      if (!selected || selected.quoteId !== input.quoteId || selected.session !== session || selected.expiresAt <= now() || unresolved(record)) throw new PurchaseError('購入確認の有効期限が切れたか、前回の購入が未確認です。');
      quote = undefined;
      const { ctx, offerId, itemTypeId, balance } = await inspect(session, selected.skinId, selected.price, selected.mode);
      if (itemTypeId !== selected.itemTypeId || offerId !== selected.offerId || balance !== selected.balance || selected.expiresAt <= now()) throw new PurchaseError('商品情報または残高が変わりました。もう一度確認してください。');
      const next = { schemaVersion: 1, account: accountKey(session), quoteId: selected.quoteId, skinId: selected.skinId, itemTypeId, offerId, price: selected.price, xid: randomUUID(), state: 'unknown' };
      // A crash after this write is ambiguous even if no HTTP response arrives.
      await save(next);
      try {
        stillSignedIn(session);
        if (selected.expiresAt <= now()) throw new PurchaseError('購入確認の有効期限が切れました。もう一度確認してください。');
      } catch (error) { await save({ ...next, state: 'failed' }); throw error; }
      try {
        const order = { XID: next.xid, OfferID: offerId };
        if (selected.mode === 'accessory') order.PurchasePrice = { [KC]: selected.price };
        const data = await json(`${ctx.base}/store/v1/order/`, { method: 'POST', headers: ctx.headers, body: JSON.stringify(order) });
        if (!UUID.test(data.OrderID) || !['ACCEPTED', 'COMPLETE', 'FAILED'].includes(data.Status)) throw new Error('Unrecognized order result');
        await save({ ...next, orderId: data.OrderID, state: 'pending' });
      } catch { /* The persisted unknown state blocks retries, including after restart. */ }
      return reconcile(session);
    }); },
    status() { return run(() => reconcile(getSession())); },
  };
}
