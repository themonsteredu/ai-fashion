import { createClient } from 'npm:@supabase/supabase-js@2.57.4';
import { avatarPath, createAvatarHandler } from './handler.js';

// Match the session signer in fashion-rooms. The private key never reaches the browser.
const secret = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default;
const publicKey = JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') || '{}').default;
const db = createClient(Deno.env.get('SUPABASE_URL'), secret, {auth:{persistSession:false, autoRefreshToken:false}});
async function data(query) {
  const {data, error} = await query;
  if (error) throw error;
  return data;
}
const table = () => db.from('fashion_avatars');
// Only the explicitly requested expo section uses SQL NULL. Always scope
// lookups and mutations, including complete/delete by their server-issued ID.
const scoped = (query, roomId) => roomId === null ? query.is('room_id', null) : query.eq('room_id', roomId);
const whereId = (query, roomId, id) => scoped(query, roomId).eq('id', id);
const byClient = (roomId, clientId) => data(scoped(table().select('*'), roomId).eq('client_id', clientId).maybeSingle());
const repo = {
  rate:(key, limit, seconds) => data(db.rpc('fashion_take_limit', {p_key:key,p_limit:limit,p_seconds:seconds})),
  room:id => data(db.from('fashion_rooms').select('id,active').eq('id',id).maybeSingle()),
  byClient,
  async reserve(row) {
    const {data, error} = await table().insert(row).select().single();
    if (!error) return data;
    // Concurrent retries of the same upload must not allocate two files.
    if (error.code === '23505') return byClient(row.room_id, row.client_id);
    throw error;
  },
  get:(roomId, id) => data(whereId(table().select('*'), roomId, id).maybeSingle()),
  publish:(roomId, id) => data(whereId(table().update({ready:true}), roomId, id).select('id').single()),
  remove:(roomId, id) => data(whereId(table().delete(), roomId, id)),
  async list(roomId) {
    const rows = [];
    for (;;) {
      const page = await data(scoped(table().select('*'), roomId).eq('ready', true)
        .order('created_at', {ascending:false}).order('id', {ascending:false}).range(rows.length, rows.length + 199));
      rows.push(...page);
      if (page.length < 200) return rows;
    }
  },
};
const bucketName = row => row.source === 'vrm' ? 'fashion-avatar-vrms' : 'fashion-avatar-images';
const bucket = row => db.storage.from(bucketName(row));
const storage = {
  async sign(rows, ttl) {
    const urls = new Map();
    const batches = new Map();
    for (const row of rows) {
      const name = bucketName(row);
      if (!batches.has(name)) batches.set(name, []);
      batches.get(name).push(row);
    }
    for (const [name, group] of batches) {
      for (let i = 0; i < group.length; i += 100) {
        const paths = new Map(group.slice(i, i + 100).map(row => [avatarPath(row), row.id]));
        const links = await data(db.storage.from(name).createSignedUrls([...paths.keys()], ttl));
        for (const link of links) if (link.signedUrl) urls.set(paths.get(link.path), link.signedUrl);
      }
    }
    return urls;
  },
  uploadUrl:async row => (await data(bucket(row).createSignedUploadUrl(avatarPath(row), {upsert:false}))).signedUrl,
  remove:row => data(bucket(row).remove([avatarPath(row)])),
  async info(row) {
    const [folder, name] = avatarPath(row).split('/');
    const items = await data(bucket(row).list(folder, {search:name, limit:10}));
    return items.find(item => item.name === name)?.metadata;
  },
  async prefix(row, length) {
    // Only read the signature and, for VRM, its JSON chunk. Large models stay in Storage.
    const {signedUrl} = await data(bucket(row).createSignedUrl(avatarPath(row), 60));
    const response = await fetch(signedUrl, {
      headers:{Range:'bytes=0-' + (length - 1)}, signal:AbortSignal.timeout(10000),
    });
    if (!response.ok || !response.body) throw Error('Cannot read avatar header');
    const reader = response.body.getReader();
    const bytes = new Uint8Array(length);
    try {
      for (let position = 0; position < length;) {
        const {value, done} = await reader.read();
        if (done) throw Error('Incomplete avatar');
        bytes.set(value.subarray(0, length - position), position);
        position += value.length;
      }
    } finally { await reader.cancel(); }
    return bytes;
  },
};
Deno.serve(createAvatarHandler({repo, storage, secret, publicKey}));
