const encoder = new TextEncoder(), decoder = new TextDecoder();
const decode = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const extensions = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['model/gltf-binary', 'vrm']]);
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'apikey,content-type,x-fashion-session',
  'Access-Control-Allow-Methods': 'POST,OPTIONS',
  'Content-Type': 'application/json', 'Cache-Control': 'no-store',
};
class RequestError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}
function fail(message, status = 400) { throw new RequestError(message, status); }

// Only fashion-rooms issues sessions. Both functions use the same key derivation.
function sessionVerifier(secret, now) {
  if (!secret) throw new Error('Missing room session secret');
  const key = crypto.subtle.importKey('raw', encoder.encode('fashion-rooms-v1:' + secret), { name:'HMAC', hash:'SHA-256' }, false, ['verify']);
  return async value => {
    try {
      const [body, signature, ...rest] = (value || '').split('.');
      if (!body || !signature || rest.length || value.length > 2000 ||
          !await crypto.subtle.verify('HMAC', await key, decode(signature), encoder.encode(body))) throw Error();
      const user = JSON.parse(decoder.decode(decode(body)));
      if (!Number.isFinite(user.exp) || user.exp <= now() || !uuid(user.sid)) throw Error();
      if (user.role === 'teacher' || (user.role === 'group' && uuid(user.roomId) &&
          Number.isInteger(user.group) && user.group >= 1 && user.group <= 6)) return user;
    } catch { /* Never trust a decoded payload unless verification succeeded. */ }
    fail('수업에 다시 입장해 주세요.', 401);
  };
}

function validateUpload({source, mime, bytes, clientId}) {
  const vrm = source === 'vrm';
  if (!uuid(clientId) || !['imported','generated','vrm'].includes(source) || !extensions.has(mime) ||
      vrm !== (mime === 'model/gltf-binary') || !Number.isInteger(bytes) || bytes < 1 ||
      bytes > (vrm ? 52428800 : 10485760)) {
    fail('PNG·JPG·WebP는 10MB, VRM은 50MB 이내로 올려 주세요.');
  }
}

// Never use user-supplied paths, filenames or bucket names.
export function avatarPath(row) {
  return (row.room_id === null ? 'expo' : row.room_id) + '/' + row.id + '.' + extensions.get(row.mime);
}

async function matchesFile(row, storage) {
  const head = await storage.prefix(row, Math.min(row.bytes, 20));
  if (row.mime === 'image/png') return [137,80,78,71,13,10,26,10].every((byte, i) => byte === head[i]);
  if (row.mime === 'image/jpeg') return head[0] === 255 && head[1] === 216 && head[2] === 255;
  if (row.mime === 'image/webp') return decoder.decode(head.subarray(0,4)) === 'RIFF' && decoder.decode(head.subarray(8,12)) === 'WEBP';
  if (row.source !== 'vrm' || head.length < 20) return false;
  const view = new DataView(head.buffer, head.byteOffset, head.byteLength);
  const jsonBytes = view.getUint32(12, true);
  if (view.getUint32(0,true) !== 0x46546c67 || view.getUint32(4,true) !== 2 || view.getUint32(8,true) !== row.bytes ||
      view.getUint32(16,true) !== 0x4e4f534a || !jsonBytes || jsonBytes > 4194304 || jsonBytes + 20 > row.bytes) return false;
  const content = await storage.prefix(row, jsonBytes + 20);
  try {
    const model = JSON.parse(decoder.decode(content.subarray(20)));
    // A shared avatar must be self-contained, never load assets from other sites.
    return !!(model.extensions?.VRM || model.extensions?.VRMC_vrm) &&
      [...(model.buffers || []), ...(model.images || [])].every(resource => !('uri' in resource));
  } catch { return false; }
}

async function listAvatars(repo, storage, roomId, previous, now) {
  const rows = await repo.list(roomId);
  // Published rows are immutable. Reuse the client's signed links for up to
  // eight minutes, reserving the final two minutes to allow for slow networks.
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode([roomId, ...rows.map(row => row.id)].join(',')));
  const fingerprint = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  const [stamp, oldFingerprint] = typeof previous === 'string' ? previous.split(':') : [];
  const age = now - Number(stamp);
  if (oldFingerprint === fingerprint && age >= 0 && age < 480000) return { unchanged:true, version:previous };
  const urls = await storage.sign(rows, 600);
  const avatars = rows.map(({id, source, mime, client_id, created_at}) => {
    const url = urls.get(id);
    if (!url) throw new Error('Missing signed URL');
    return {id, source, mime, client_id, created_at, url};
  });
  return {avatars, version:now + ':' + fingerprint};
}

export function createAvatarHandler({repo, storage, secret, publicKey, now = () => Date.now()}) {
  const authenticate = sessionVerifier(secret, now);

  async function publish(row, info) {
    if (!info || Number(info.size) !== row.bytes || String(info.mimetype).split(';')[0] !== row.mime) {
      fail('아바타 업로드를 마치지 못했어요. 다시 공유해 주세요.', 409);
    }
    if (!await matchesFile(row, storage)) fail('공유할 수 없는 파일이에요. 그림이나 전용 VRM 파일을 확인해 주세요.');
    await repo.publish(row.room_id, row.id);
  }

  async function run(req) {
    if (req.method !== 'POST') fail('지원하지 않는 요청이에요.', 405);
    if (!publicKey || req.headers.get('apikey') !== publicKey) fail('접근할 수 없어요.', 401);
    const raw = await req.text();
    if (raw.length > 8192) fail('요청이 너무 커요.', 413);
    let body;
    try { body = JSON.parse(raw); } catch { fail('요청 형식을 확인해 주세요.'); }
    if (!body || !['upload','complete','list','delete'].includes(body.action)) fail('지원하지 않는 요청이에요.');
    const {action, id} = body;
    const expo = body.scope === 'expo';
    const token = req.headers.get('x-fashion-session');
    let roomId, ipKey;
    if (expo) {
      // Do not silently publish a classroom request to the open gallery.
      if ('roomId' in body || (action !== 'delete' && token !== null)) fail('전시용 아바타 요청을 확인해 주세요.');
      roomId = null;
      const ip = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown';
      const digest = await crypto.subtle.digest('SHA-256', encoder.encode(ip));
      ipKey = btoa(String.fromCharCode(...new Uint8Array(digest)));
      // Allow for a large group of visitors behind one venue Wi-Fi address.
      const list = action === 'list';
      if (!await repo.rate((list ? 'expo-list:' : 'expo-write:') + ipKey, list ? 900 : 240, 60)) {
        fail('잠시 후 다시 시도해 주세요.', 429);
      }
    }
    if (!expo || action === 'delete') {
      const user = await authenticate(token);
      const teacher = user.role === 'teacher';
      if (action === 'delete' && !teacher) fail('선생님만 공유 아바타를 삭제할 수 있어요.', 403);
      if (!await repo.rate('avatar-session:' + user.sid, 180, 60)) fail('잠시 후 다시 시도해 주세요.', 429);
      if (!expo) {
        roomId = teacher ? body.roomId : user.roomId;
        if (!uuid(roomId)) fail('수업방을 확인해 주세요.');
        const room = await repo.room(roomId);
        if (!room || (!room.active && !teacher)) fail('종료된 수업방이에요. 선생님께 확인해 주세요.', 403);
      }
    }

    if (action === 'list') return listAvatars(repo, storage, roomId, body.version, now());

    if (action === 'upload') {
      validateUpload(body);
      const {source, mime, bytes, clientId} = body;
      let row = await repo.byClient(roomId, clientId);
      const retry = !!row;
      if (!row) {
        const allowed = expo
          ? await repo.rate('expo-uploads:' + ipKey, 360, 3600) && await repo.rate('expo-uploads-total', 720, 3600)
          : await repo.rate('avatar-uploads:' + roomId, 360, 3600);
        if (!allowed) fail('아바타를 많이 올렸어요. 잠시 후 다시 시도해 주세요.', 429);
        row = await repo.reserve({id:crypto.randomUUID(), room_id:roomId, client_id:clientId, source, mime, bytes});
      }
      if (row.bytes !== bytes || row.mime !== mime || row.source !== source) fail('다른 아바타로 저장된 항목이에요.', 409);
      if (row.ready) return {id:row.id, saved:true};
      // A previous PUT can succeed before the browser receives its response.
      if (retry) {
        const info = await storage.info(row);
        if (info) {
          await publish(row, info);
          return {id:row.id, saved:true};
        }
      }
      return {id:row.id, uploadUrl:await storage.uploadUrl(row)};
    }

    if (!uuid(id)) fail('아바타를 확인해 주세요.');
    const row = await repo.get(roomId, id);
    if (!row) fail('공유한 아바타를 찾지 못했어요.', 404);
    if (action === 'delete') {
      await storage.remove(row);
      await repo.remove(roomId, id);
      return {deleted:true};
    }

    if (!row.ready) await publish(row, await storage.info(row));
    return {saved:true};
  }

  return async req => {
    if (req.method === 'OPTIONS') return new Response(null, {status:204, headers});
    try { return Response.json(await run(req), {headers}); }
    catch (error) {
      if (error instanceof RequestError) return Response.json({error:error.message}, {status:error.status, headers});
      return Response.json({error:'아바타 공유 서버에 연결하지 못했어요. 잠시 후 다시 시도해 주세요.'}, {status:500, headers});
    }
  };
}
