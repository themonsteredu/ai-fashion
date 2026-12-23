-- Requires fashion_rooms.sql. One private library per room across all six groups.
begin;
create table public.fashion_avatars (
  id uuid primary key,
  room_id uuid not null references public.fashion_rooms(id),
  client_id uuid not null,
  source text not null check (source in ('imported','generated','vrm')),
  mime text not null,
  bytes integer not null check (bytes > 0),
  ready boolean not null default false,
  created_at timestamptz not null default now(),
  unique (room_id,client_id),
  check (
    (source in ('imported','generated') and mime in ('image/png','image/jpeg','image/webp') and bytes <= 10485760)
    or (source='vrm' and mime='model/gltf-binary' and bytes <= 52428800)
  )
);
create index fashion_avatars_room_idx on public.fashion_avatars (room_id,created_at desc,id desc) where ready;
alter table public.fashion_avatars enable row level security;
revoke all on public.fashion_avatars from public,anon,authenticated;
grant select,insert,update,delete on public.fashion_avatars to service_role;

-- Separate limits are enforced on the actual uploads as well as the declared sizes.
insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types) values
  ('fashion-avatar-images','fashion-avatar-images',false,10485760,array['image/png','image/jpeg','image/webp']),
  ('fashion-avatar-vrms','fashion-avatar-vrms',false,52428800,array['model/gltf-binary']);
create policy fashion_private_avatars_guard on storage.objects as restrictive for all to anon,authenticated
  using (bucket_id not in ('fashion-avatar-images','fashion-avatar-vrms'))
  with check (bucket_id not in ('fashion-avatar-images','fashion-avatar-vrms'));
commit;
