-- Apply after fashion_avatars.sql. No existing room files are made public.
begin;
alter table public.fashion_avatars alter column room_id drop not null;
create unique index fashion_avatars_expo_client_idx
  on public.fashion_avatars (client_id) where room_id is null;
commit;
