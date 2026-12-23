import {avatarRequest, downloadAvatar, extension, shareAvatar, VRM_MIME} from './avatar-sharing.js';
import {readSession, TEACHER_SESSION} from './group-room-api.js';

const DATABASE = 'fashion-avatar-library-v1';
const STORE = 'avatars';
const CHANGE_EVENT = 'fashion:avatar-library-change';
const $ = (id) => document.getElementById(id);
let dbPromise = null, initialized = false, handlers = null, renderVersion = 0, objectUrls = [];

function openDatabase() {
  if (!globalThis.indexedDB) return Promise.reject(new Error('storage-unavailable'));
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE, { keyPath: 'id' });
    };
    request.onerror = () => reject(request.error || new Error('storage-open'));
    request.onblocked = () => reject(new Error('storage-blocked'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
  }).catch((error) => { dbPromise = null; throw error; });
  return dbPromise;
}

async function transact(mode, operation) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    let result, settled = false;
    const transaction = db.transaction(STORE, mode);
    const request = operation(transaction.objectStore(STORE));
    request.onsuccess = () => { result = request.result; };
    request.onerror = () => { if (!settled) { settled = true; reject(request.error || new Error('storage-request')); } };
    transaction.oncomplete = () => { if (!settled) { settled = true; resolve(result); } };
    transaction.onabort = transaction.onerror = () => { if (!settled) { settled = true; reject(transaction.error || new Error('storage-transaction')); } };
  });
}

const pending = new Map();
let remote = [], version = '', lastList = 0, connected = false;
let bulk = false, busy = false, refreshId = 0;

function uuid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, key => {
    const n = crypto.getRandomValues(new Uint8Array(1))[0] & 15;
    return (key === 'x' ? n : (n & 3) | 8).toString(16);
  });
}

function updateStatus(message, error = false) {
  if (!initialized) return;
  const el = $('avatar-sync-status');
  el.textContent = message; el.dataset.error = String(error);
  if (isOpen()) $('avatar-library-status').textContent = message;
}
function changed() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE_EVENT));
}

export async function saveAvatar(image, {source='generated', model='', quality='', style='', name=''} = {}) {
  if (!(image instanceof Blob) || !image.size ||
      (source === 'vrm' ? image.type !== VRM_MIME : !/^image\/(png|jpeg|webp)$/.test(image.type))) throw Error('invalid-avatar');
  const id = uuid();
  const record = {id, clientId:id, image, source, model, quality, style, name:String(name).slice(0,120), createdAt:Date.now()};
  await transact('readwrite', store => store.add(record));
  changed();
  return id;
}

export async function listAvatars() {
  const records = await transact('readonly', store => store.getAll());
  return records.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteAvatar(id) {
  await transact('readwrite', store => store.delete(id));
  changed();
}

// Persist the intent separately from the publication receipt. Older local-only
// entries are never published by a page visit or a background retry.
async function publish(record) {
  if (pending.has(record.id)) return pending.get(record.id);
  const work = (async () => {
    if (!record.clientId) record.clientId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(record.id) ? record.id : uuid();
    record.publication = 'pending';
    let local = false;
    try { await transact('readwrite', store => store.put(record)); local = true; }
    catch { /* Storage may be full. An online visitor can still share. */ }
    try {
      record.remoteId = await shareAvatar(record);
    } catch (error) {
      if (!local) throw error;
      return {local, shared:false, message:'이 기기에만 저장됐어요. 아바타 목록에서 다시 공유해 주세요.'};
    }
    record.publication = 'shared';
    if (local) {
      try { await transact('readwrite', store => store.put(record)); }
      catch { /* A retry uses the same clientId and cannot duplicate an upload. */ }
    }
    return {local, shared:true, message:'모든 기기에서 이 아바타를 볼 수 있어요.'};
  })();
  pending.set(record.id, work);
  try { return await work; } finally { pending.delete(record.id); }
}

export async function saveAndShare(image, {source='generated', model='', quality='', style=''} = {}) {
  const id = uuid();
  updateStatus('아바타를 모든 기기에 공유하고 있어요…');
  try {
    const result = await publish({id, clientId:id, image, source, model, quality, style, createdAt:Date.now()});
    updateStatus(result.message, !result.shared);
    void refresh();
    return result;
  } catch (error) {
    updateStatus('저장과 공유에 실패했어요. 원본 파일을 보관해 주세요.', true);
    throw error;
  }
}

export function isOpen() { return initialized && $('avatar-library').open; }
export function isSaving() { return bulk || !!pending.size; }

export function init(options) {
  if (initialized) return;
  initialized = true; handlers = options;
  $('btn-saved-avatars').addEventListener('click', open);
  $('avatar-library-close').addEventListener('click', close);
  $('avatar-library-refresh').addEventListener('click', () => refresh(true));
  $('avatar-share-all').addEventListener('click', () => shareLocal(true));
  $('avatar-library').addEventListener('cancel', event => { event.preventDefault(); close(); });
  window.addEventListener(CHANGE_EVENT, () => void refresh());
  window.addEventListener('online', () => void shareLocal(false));
  window.addEventListener('focus', () => void refresh());
  window.addEventListener('keydown', event => {
    if (!isOpen() || handlers.isOtherDialogOpen?.() || event.key !== 'Escape') return;
    event.preventDefault(); event.stopImmediatePropagation(); close();
  }, true);
  setInterval(() => {
    if (!document.hidden && !busy && !isSaving() && (isOpen() || $('screen-start').classList.contains('active'))) void refresh();
  }, 12000);
  void shareLocal(false);
}

async function open() {
  if (isOpen()) return;
  $('avatar-library-grid').replaceChildren();
  $('avatar-library-status').textContent = '아바타를 불러오는 중…';
  $('avatar-library').showModal();
  const view = renderVersion;
  // Show a cached list even on a slow or offline connection.
  void listAvatars().then(local => {
    if (isOpen() && view === renderVersion && !busy && !bulk) render(mergeRecords(local));
  }).catch(() => {});
  await refresh(false, true);
}

function clearUrls() { for (const url of objectUrls) URL.revokeObjectURL(url); objectUrls = []; }
function close() {
  renderVersion++; clearUrls(); $('avatar-library-grid').replaceChildren();
  if (isOpen()) $('avatar-library').close();
}

function mergeRecords(local) {
  const mine = new Map(local.map(record => [record.clientId || record.id, record]));
  const merged = remote.map(row => {
    const own = mine.get(row.client_id);
    mine.delete(row.client_id);
    return {...row, image:own?.image, localId:own?.id, remoteId:row.id, createdAt:Date.parse(row.created_at)};
  });
  for (const record of mine.values()) {
    // A teacher's deletion on another device must never be undone on refresh.
    if (record.remoteId && connected) continue;
    merged.push({...record, localId:record.id, mime:record.image.type});
  }
  return merged.sort((a,b) => b.createdAt - a.createdAt);
}

async function refresh(force = false, opening = false) {
  const requestId = ++refreshId;
  const localPromise = listAvatars().catch(() => null);
  let list, failed = false;
  try {
    const fresh = Date.now() - lastList < 450000 && remote.every(row => Date.now() - row.fetched < 420000);
    list = await avatarRequest('list', {version:force || !fresh ? '' : version});
  } catch { failed = true; }
  const local = await localPromise;
  if (requestId !== refreshId) return;
  const previous = connected;
  connected = !failed;
  if (list?.avatars) {
    const previousLinks = new Map(remote.map(r => [r.id, r]));
    remote = list.avatars.map(row => {
      const prior = previousLinks.get(row.id);
      return !force && prior && Date.now() - prior.fetched < 420000 ? prior : {...row, fetched:Date.now()};
    });
    version = list.version; lastList = Date.now();
  }
  const records = mergeRecords(local || []);
  const unsent = records.filter(row => !row.remoteId);
  const failedUploads = unsent.filter(row => row.publication === 'pending' && !pending.has(row.id));
  const sharedCount = remote.length;
  $('saved-avatar-count').textContent = '(' + records.length + ')';
  $('avatar-share-all').hidden = !unsent.length;
  $('avatar-share-all').disabled = isSaving();
  $('avatar-share-all').textContent = '이 기기에만 있는 ' + unsent.length + '개 모두 공유';
  if (!isSaving() && !busy) {
    const status = failed ? (local ? '공유 목록에 연결하지 못했어요. 이 기기에 저장된 작품도 볼 수 있어요.' : '아바타를 불러오지 못했어요. 인터넷 연결을 확인해 주세요.')
      : failedUploads.length ? '공유 대기 ' + failedUploads.length + '개 · 목록에서 다시 공유해 주세요.'
      : unsent.length ? '공유 ' + sharedCount + '개 · 이 기기에만 있는 ' + unsent.length + '개는 목록에서 공유할 수 있어요.'
      : sharedCount ? '모든 기기에서 공유 중 · ' + sharedCount + '개' : '첫 아바타를 올려 보세요.';
    updateStatus(status, failed || !!failedUploads.length);
  }
  if (!isOpen() || busy || (bulk && !opening)) return;
  if (list?.unchanged && previous && !opening && !force && !unsent.length && $('avatar-library-grid').childElementCount === records.length) return;
  render(records);
}

function render(records) {
  renderVersion++;
  clearUrls();
  $('avatar-library-grid').replaceChildren(...records.map(tile));
}

async function shareLocal(includeLegacy, single) {
  if (bulk || (includeLegacy && busy)) return;
  bulk = true; $('avatar-share-all').disabled = true;
  try {
    const rows = (single ? [single] : await listAvatars().catch(() => [])).filter(record =>
      !record.remoteId && !pending.has(record.id) && (includeLegacy || record.publication === 'pending') &&
      !remote.some(item => item.client_id === (record.clientId || record.id)));
    if (!rows.length) return;
    if (includeLegacy && !window.confirm('아바타 ' + rows.length + '개를 공유할까요? 이 사이트에 접속한 누구나 그림을 보고 저장할 수 있어요.')) return;
    for (const [i, row] of rows.entries()) {
      updateStatus('아바타 공유 중 · ' + (i+1) + ' / ' + rows.length);
      const result = await publish(row);
      if (!result.shared && !navigator.onLine) break;
    }
  } catch { updateStatus('공유하지 못했어요. 잠시 후 다시 시도해 주세요.', true); }
  finally { bulk = false; $('avatar-share-all').disabled = false; await refresh(true); }
}

function button(text, handler, className='realify-link') {
  const el = document.createElement('button');
  el.type = 'button'; el.className = className; el.textContent = text;
  el.addEventListener('click', handler);
  return el;
}

function tile(record) {
  const article = document.createElement('article'); article.className = 'saved-avatar';
  const vrm = record.source === 'vrm';
  const label = vrm ? '3D 아바타' : record.source === 'generated' ? 'AI 실사화' : '업로드 원본';
  const run = async callback => {
    if (busy) return;
    busy = true;
    const view = renderVersion;
    try {
      $('avatar-library-status').textContent = '아바타를 준비하고 있어요…';
      const file = await downloadAvatar(record);
      if (view !== renderVersion || !isOpen()) return;
      await callback(file);
    } catch { if (view === renderVersion) $('avatar-library-status').textContent = '새로고침 후 아바타를 다시 선택해 주세요.'; }
    finally { busy = false; }
  };
  const apply = button('', () => run(file => { close(); void handlers.onChoose(file, record.source); }), 'saved-avatar-use');
  if (handlers.galleryOnly && vrm) apply.disabled = true;
  if (vrm) {
    const badge = document.createElement('span'); badge.className = 'saved-avatar-vrm'; badge.textContent = 'VRM';
    apply.append(badge);
  } else {
    const image = document.createElement('img');
    image.alt = label; image.loading = 'lazy'; image.referrerPolicy = 'no-referrer';
    if (record.image) { image.src = URL.createObjectURL(record.image); objectUrls.push(image.src); }
    else image.src = record.url;
    apply.append(image);
  }
  const caption = document.createElement('span');
  const date = new Date(record.createdAt).toLocaleString('ko-KR', {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'});
  caption.textContent = label + ' · ' + (record.remoteId ? '공유' : '이 기기') + ' · ' + date;
  const callToAction = document.createElement('strong'); callToAction.textContent = handlers.galleryOnly
    ? (vrm ? '3D 지원 기기에서 사용' : '이 아바타 선택') : '이 아바타로 모션 인식';
  apply.append(caption, callToAction);
  const actions = document.createElement('div'); actions.className = 'saved-avatar-actions';
  if (!record.remoteId) actions.append(button('모두에게 공유', () => shareLocal(true, record)));
  if (!vrm) {
    if (record.source === 'imported') actions.append(button('AI 실사화', () => run(file => { close(); void handlers.onConvert(file); })));
    actions.append(button('AI 자세 보완', () => run(file => { close(); void handlers.onPrepare(file); })));
  }
  actions.append(button('다운로드', () => run(file => {
    const link = document.createElement('a'); link.href = URL.createObjectURL(file);
    link.download = 'avatar_' + record.createdAt + '.' + extension(file.type);
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(link.href), 30000);
    $('avatar-library-status').textContent = '다운로드를 시작했어요.';
  })));
  const teacher = readSession(TEACHER_SESSION);
  if (!record.remoteId || teacher?.token) actions.append(button('삭제', async () => {
    if (busy || bulk || pending.has(record.localId)) return;
    if (!record.remoteId && !(await handlers.authorizeDelete())) return;
    if (!isOpen() || !window.confirm(record.remoteId ? '모든 기기의 공유 목록에서 이 아바타를 삭제할까요?' : '이 기기의 아바타를 삭제할까요?')) return;
    try {
      if (record.remoteId) await avatarRequest('delete', {id:record.remoteId}, globalThis.fetch, teacher.token);
      if (record.localId) await deleteAvatar(record.localId);
      await refresh(true);
    } catch { $('avatar-library-status').textContent = '삭제할 수 없어요. 교사용 설정에서 다시 로그인해 주세요.'; }
  }));
  article.append(apply, actions); return article;
}
