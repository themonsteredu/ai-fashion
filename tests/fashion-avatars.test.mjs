import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRoomHandler } from '../supabase/functions/fashion-rooms/handler.js';
import { avatarPath, createAvatarHandler } from '../supabase/functions/fashion-avatars/handler.js';

const roomA = '11111111-1111-4111-8111-111111111111';
const roomB = '22222222-2222-4222-8222-222222222222';
const png = Uint8Array.of(137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82);
const upload = (overrides = {}) => ({clientId:crypto.randomUUID(), source:'imported', mime:'image/png', bytes:png.length, ...overrides});

async function setup() {
  const room = {id:roomA, code:'112233', active:true};
  const other = {id:roomB, code:'332211', active:true};
  const rows = new Map(), files = new Map();
  let clock = Date.now(), blocked = '', signRequests = 0;
  const get = (roomId, id) => rows.get(id)?.room_id === roomId ? rows.get(id) : null;
  const repo = {
    checkPin:pin => pin === '5678',
    rate:key => !blocked || !key.startsWith(blocked),
    roomByCode:code => [room,other].find(r => r.code === code),
    room:id => [room,other].find(r => r.id === id),
    list:roomId => [...rows.values()].filter(row => row.room_id === roomId && row.ready),
    byClient:(roomId, clientId) => [...rows.values()].find(row => row.room_id === roomId && row.client_id === clientId),
    get,
    reserve:row => {
      row.created_at = new Date(clock).toISOString();
      rows.set(row.id, row);
      return row;
    },
    publish:(roomId, id) => { get(roomId,id).ready = true; },
    remove:(roomId, id) => rows.delete(get(roomId,id).id),
  };
  const storage = {
    uploadUrl:row => 'https://example.test/put/' + avatarPath(row),
    sign:(records, ttl) => {
      signRequests++;
      return new Map(records.map(row => [row.id, 'https://example.test/read/' + avatarPath(row) + '?ttl=' + ttl]));
    },
    remove:row => files.delete(row.id),
    info:row => files.get(row.id)?.metadata,
    prefix:(row, length) => files.get(row.id).content.subarray(0, length),
  };
  const options = {repo, storage, secret:'local-test-only', publicKey:'public-test', now:() => clock};
  const handler = createAvatarHandler(options), rooms = createRoomHandler(options);
  async function call(action, payload = {}, token = '', key = options.publicKey) {
    const fn = ['join','login'].includes(action) ? rooms : handler;
    const res = await fn(new Request('https://example.test/', {
      method:'POST', headers:{apikey:key, ...(token ? {'x-fashion-session':token} : {})},
      body:JSON.stringify({action,...payload}),
    }));
    return {status:res.status, ...await res.json()};
  }
  const group = async (code, group) => (await call('join', {code, group})).token;
  return {
    room, rows, files, call,
    one:await group(room.code,1), two:await group(room.code,6), stranger:await group(other.code,2),
    teacher:(await call('login',{pin:'5678'})).token,
    advance:duration => { clock += duration; }, block:prefix => { blocked = prefix; },
    signed:() => signRequests,
    put:(id, content = png, mime = 'image/png') => files.set(id, {content, metadata:{size:content.length, mimetype:mime}}),
  };
}

test('same-room groups share only completed files; a requested room cannot override membership', async () => {
  const f = await setup();
  const item = upload({roomId:roomB, source:'generated'});
  const {id, uploadUrl} = await f.call('upload',item,f.one);
  assert.equal(uploadUrl, 'https://example.test/put/' + roomA + '/' + id + '.png');
  assert.deepEqual((await f.call('list',{},f.two)).avatars, []);
  assert.equal((await f.call('complete',{id},f.one)).status,409);
  f.put(id);
  assert.equal((await f.call('complete',{id,roomId:roomA},f.stranger)).status,404);
  assert.equal((await f.call('complete',{id},f.one)).saved,true);
  const {avatars} = await f.call('list',{roomId:roomB},f.two);
  assert.equal(avatars.length,1);
  assert.deepEqual(avatars[0],{id, client_id:item.clientId, source:'generated', mime:'image/png',
    created_at:f.rows.get(id).created_at, url:'https://example.test/read/' + roomA + '/' + id + '.png?ttl=600'});
  assert.deepEqual((await f.call('list',{roomId:roomA},f.stranger)).avatars,[]);
});

test('teacher can review closed classes and delete from the selected room only', async () => {
  const f = await setup();
  const {id} = await f.call('upload',upload(),f.one);
  f.put(id);
  await f.call('complete',{id},f.one);
  assert.equal((await f.call('delete',{roomId:roomA,id},f.two)).status,403);
  assert.equal((await f.call('delete',{roomId:roomB,id},f.teacher)).status,404);
  f.room.active = false;
  assert.equal((await f.call('list',{},f.one)).status,403);
  assert.equal((await f.call('upload',upload(),f.one)).status,403);
  assert.equal((await f.call('complete',{id},f.one)).status,403);
  assert.equal((await f.call('list',{},f.teacher)).status,400);
  assert.equal((await f.call('list',{roomId:roomA},f.teacher)).avatars.length,1);
  assert.equal((await f.call('delete',{roomId:roomA,id},f.teacher)).deleted,true);
  assert.equal(f.rows.size,0);
  assert.equal(f.files.size,0);
});

test('expired or invalid room sessions, missing key and rate limits fail closed', async () => {
  const f = await setup();
  assert.equal((await f.call('list')).status,401);
  assert.equal((await f.call('list',{},f.one,'')).status,401);
  const [body,sig] = f.one.split('.');
  const modified = {...JSON.parse(Buffer.from(body, 'base64url')),role:'teacher'};
  assert.equal((await f.call('list',{roomId:roomB},Buffer.from(JSON.stringify(modified)).toString('base64url') + '.' + sig)).status,401);
  f.block('avatar-uploads:');
  assert.equal((await f.call('upload',upload(),f.one)).status,429);
  assert.equal(f.rows.size,0);
  f.block('avatar-session:');
  assert.equal((await f.call('list',{},f.one)).status,429);
  f.advance(9 * 3600000);
  assert.equal((await f.call('list',{},f.one)).status,401);
});

test('retrying a lost PUT or completion response is idempotent and scoped by room',async () => {
  const f = await setup(), item = upload();
  const {id} = await f.call('upload',item,f.one);
  assert.equal((await f.call('upload',item,f.one)).id,id);
  f.put(id);
  assert.deepEqual(await f.call('upload',item,f.one),{status:200,id,saved:true});
  assert.equal((await f.call('complete',{id},f.one)).saved,true);
  assert.deepEqual(await f.call('upload',item,f.one),{status:200,id,saved:true});
  assert.equal((await f.call('upload',{...item,bytes:4},f.one)).status,409);
  assert.equal(f.rows.size,1);
  assert.notEqual((await f.call('upload',item,f.stranger)).id,id);
});

test('polling avoids signing unchanged lists and refreshes before expiration',async () => {
  const f = await setup();
  const {version} = await f.call('list',{},f.two);
  assert.equal((await f.call('list',{version},f.two)).unchanged,true);
  assert.equal(f.signed(),1);
  const {id} = await f.call('upload',upload(),f.one);
  f.put(id);
  await f.call('complete',{id},f.one);
  const changed = await f.call('list',{version},f.two);
  assert.equal(changed.avatars.length,1);
  f.advance(479000);
  assert.equal((await f.call('list',{version:changed.version},f.two)).unchanged,true);
  f.advance(2000);
  assert.equal((await f.call('list',{version:changed.version},f.two)).avatars.length,1);
  assert.equal(f.signed(),3);
});

test('type, size and file signatures are validated before listing', async () => {
  const f = await setup();
  const vrm = {source:'vrm', mime:'model/gltf-binary'};
  for (const invalid of [{clientId:'bad'},{mime:'image/svg+xml'},{mime:vrm.mime},{source:'vrm'},{source:'other'},
    {bytes:0},{bytes:1.1},{bytes:10485761},{...vrm, bytes:52428801}]) {
    assert.equal((await f.call('upload',upload(invalid),f.one)).status,400);
  }
  assert.equal(f.rows.size,0);
  const {id} = await f.call('upload', upload(), f.one);
  f.put(id,png,'image/webp');
  assert.equal((await f.call('complete',{id},f.one)).status,409);
  f.put(id,png.slice(0,9));
  assert.equal((await f.call('complete',{id},f.one)).status,409);
  f.put(id,new Uint8Array(png.length));
  assert.equal((await f.call('complete',{id},f.one)).status,400);
  assert.deepEqual((await f.call('list',{},f.two)).avatars,[]);
  for (const [mime,content] of [['image/jpeg',Uint8Array.of(255,216,255,224)],['image/webp',Buffer.from('RIFF0000WEBP')]]) {
    const {id} = await f.call('upload',upload({mime,bytes:content.length}),f.one);
    f.put(id,content,mime);
    assert.equal((await f.call('complete',{id},f.one)).saved,true);
  }
});

test('self-contained VRM is shared while references to other websites are rejected', async () => {
  const f = await setup();
  const sample = await readFile(new URL('../sample_avatar.vrm', import.meta.url));
  const external = Buffer.from('{"extensions":{"VRMC_vrm":{}},"images":[{"uri":"https://example.test/avatar"}]}');
  const invalid = Buffer.concat([sample.subarray(0,20),external]);
  invalid.writeUInt32LE(invalid.length,8);
  invalid.writeUInt32LE(external.length,12);
  for (const data of [sample,invalid]) {
    const item = upload({source:'vrm',mime:'model/gltf-binary',bytes:data.length});
    const {id,uploadUrl} = await f.call('upload',item,f.one);
    assert.ok(uploadUrl.endsWith('.vrm'));
    f.put(id,data,item.mime);
    assert.equal((await f.call('complete',{id},f.one)).status,data === sample ? 200 : 400);
  }
  assert.equal((await f.call('list',{},f.two)).avatars.length,1);
});

const expo = {scope:'expo'};
test('expo works without a code or session, never exposes pending IDs or allows an overwrite', async () => {
  const f = await setup(), item = upload(expo);
  const {id, uploadUrl} = await f.call('upload',item);
  assert.equal(uploadUrl,'https://example.test/put/expo/' + id + '.png');
  assert.equal(f.rows.get(id).room_id,null);
  assert.deepEqual((await f.call('list',expo)).avatars,[]);
  f.put(id);
  assert.equal((await f.call('complete',{...expo,id})).saved,true);
  const {avatars,version} = await f.call('list',expo);
  assert.equal(avatars.length,1);
  assert.equal(avatars[0].url,'https://example.test/read/expo/' + id + '.png?ttl=600');
  assert.equal((await f.call('list',{...expo,version})).unchanged,true);
  assert.deepEqual(await f.call('upload',{...item,clientId:avatars[0].client_id}),{status:200,id,saved:true});
  assert.equal((await f.call('upload',{...item,source:'generated'})).status,409);
  assert.equal(f.rows.size,1);
  assert.equal((await f.call('delete',{...expo,id})).status,401);
  assert.equal((await f.call('delete',{...expo,id},f.one)).status,403);
  assert.equal((await f.call('delete',{...expo,id},f.teacher)).deleted,true);
  assert.equal(f.rows.size,0);
  assert.equal(f.files.size,0);
});

test('expo is isolated from existing classroom uploads, even for identical client IDs',async () => {
  const f = await setup(), item = upload();
  const classroom = await f.call('upload',item,f.one);
  f.put(classroom.id);
  assert.equal((await f.call('complete',{...expo,id:classroom.id})).status,404);
  await f.call('complete',{id:classroom.id},f.one);
  assert.deepEqual((await f.call('list',expo)).avatars,[]);
  assert.equal((await f.call('delete',{...expo,id:classroom.id},f.teacher)).status,404);
  const exhibit = await f.call('upload',{...item,...expo});
  assert.notEqual(exhibit.id,classroom.id);
  f.put(exhibit.id);
  assert.equal((await f.call('complete',{id:exhibit.id},f.one)).status,404);
  await f.call('complete',{...expo,id:exhibit.id});
  assert.equal((await f.call('delete',{roomId:roomA,id:exhibit.id},f.teacher)).status,404);
  assert.deepEqual((await f.call('list',expo)).avatars.map(row => row.id),[exhibit.id]);
  assert.deepEqual((await f.call('list',{},f.two)).avatars.map(row => row.id),[classroom.id]);
});

test('anonymous expo requires explicit scope and key, rejects ambiguous room data and rate limits requests',async () => {
  const f = await setup();
  assert.equal((await f.call('list',expo,'','wrong-key')).status,401);
  assert.equal((await f.call('list',{})).status,401);
  assert.equal((await f.call('list',{scope:'misspelling'})).status,401);
  assert.equal((await f.call('upload',upload({...expo,roomId:roomA}))).status,400);
  assert.equal((await f.call('upload',upload(expo),f.two)).status,400);
  assert.equal((await f.call('delete',{...expo,roomId:roomA,id:crypto.randomUUID()},f.teacher)).status,400);
  f.block('expo-list:');
  assert.equal((await f.call('list',expo)).status,429);
  for (const prefix of ['expo-write:', 'expo-uploads:', 'expo-uploads-total']) {
    f.block(prefix);
    assert.equal((await f.call('upload',upload(expo))).status,429);
  }
  assert.equal(f.rows.size,0);
});
