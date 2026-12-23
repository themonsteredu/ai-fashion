import {SHARED_API_URL, SHARED_PUBLIC_KEY} from './shared-api.js';

const endpoint = SHARED_API_URL.replace(/ai-fashion-api$/, 'fashion-avatars');
export const VRM_MIME = 'model/gltf-binary';

export async function avatarRequest(action, data = {}, fetchImpl = globalThis.fetch, teacherToken = '') {
  let response, result;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(25000),
      headers: {'Content-Type':'application/json', apikey: SHARED_PUBLIC_KEY, ...(teacherToken ? {'x-fashion-session':teacherToken} : {})},
      body: JSON.stringify({...data, scope:'expo', action}),
    });
    result = await response.json();
  } catch { throw Error('아바타 공유 서버에 연결하지 못했어요. 인터넷을 확인해 주세요.'); }
  if (!response.ok) throw Object.assign(Error(typeof result.error === 'string' ? result.error : '아바타 공유에 실패했어요.'), {status:response.status});
  return result;
}

export async function shareAvatar(record, fetchImpl = globalThis.fetch) {
  const {image, source, clientId} = record;
  const mime = source === 'vrm' ? VRM_MIME : image.type;
  const call = (action, data) => avatarRequest(action, data, fetchImpl);
  const ticket = await call('upload', {source, clientId, mime, bytes:image.size});
  if (!ticket.saved) {
    try {
      await fetchImpl(ticket.uploadUrl, {
        method:'PUT', headers:{'Content-Type':mime, 'x-upsert':'false'}, body:image,
        credentials:'omit', referrerPolicy:'no-referrer', signal:AbortSignal.timeout(120000),
      });
    } catch { /* A lost response may still mean the file arrived. Verify with the server. */ }
    const result = await call('complete', {id:ticket.id});
    if (!result.saved) throw Error('아바타 공유를 완료하지 못했어요.');
  }
  return ticket.id;
}

export async function downloadAvatar(record, fetchImpl = globalThis.fetch) {
  if (record.image) return record.image;
  const response = await fetchImpl(record.url, {
    credentials:'omit', referrerPolicy:'no-referrer', signal:AbortSignal.timeout(90000),
  });
  if (!response.ok) throw Error('새로고침 후 아바타를 다시 선택해 주세요.');
  const blob = await response.blob();
  if (!blob.size) throw Error('파일을 열지 못했어요. 다시 시도해 주세요.');
  return new File([blob], 'avatar.' + extension(record.mime), {type:record.mime});
}

export function extension(mime) {
  return ({'image/jpeg':'jpg','image/webp':'webp',[VRM_MIME]:'vrm'})[mime] || 'png';
}
