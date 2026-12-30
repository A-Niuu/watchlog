-- 我的觀看紀錄：Supabase 資料庫結構
-- 用法：Supabase 後台 → SQL Editor → 貼上整份 → Run。重複執行不會出錯。

-- ========== 成員名單 ==========
-- 用 LINE 登入過的人都會出現在這裡；approved = true 才能讀寫。
-- name 是卡片上「最後更新者」顯示的名字，可以直接在後台改成想要的稱呼（例如「老婆」）。
create table if not exists public.members (
  line_user_id text primary key,
  user_id      uuid unique references auth.users(id) on delete set null,
  name         text not null default '',
  approved     boolean not null default false,
  created_at   timestamptz not null default now()
);
-- can_hide = true 的人，App 裡才會出現「只有我看得到」的勾選框（在後台設定）
alter table public.members add column if not exists can_hide boolean not null default false;

-- ========== 系列與作品 ==========
-- data 欄位存的內容跟原本 App 的資料格式一模一樣（JSON），方便直接搬過來。
create table if not exists public.series (
  id         text primary key,
  data       jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

create table if not exists public.items (
  id         text primary key,
  data       jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

-- 判斷目前登入的人是不是已核准的成員
create or replace function public.is_member()
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.members m
    where m.user_id = auth.uid() and m.approved
  );
$$;

-- 每次寫入自動記錄時間和更新者（機器人用管理金鑰寫入時，沿用它自己填的 updated_by）
create or replace function public.touch_row()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := now();
  new.updated_by := coalesce(auth.uid(), new.updated_by);
  return new;
end;
$$;

drop trigger if exists series_touch on public.series;
create trigger series_touch before insert or update on public.series
  for each row execute function public.touch_row();

drop trigger if exists items_touch on public.items;
create trigger items_touch before insert or update on public.items
  for each row execute function public.touch_row();

-- ========== 只有自己看得到的作品 ==========
-- data.hidden 存設定的人的 user_id；沒有這個欄位就是大家都看得到。
-- 系列設了 hidden，底下的作品也一起看不到。別人讀不到、改不到，也收不到即時同步。
create or replace function public.can_see(d jsonb)
returns boolean language sql stable set search_path = ''
as $$
  select coalesce(d->>'hidden', '') in ('', coalesce(auth.uid()::text, ''));
$$;
create or replace function public.can_see_item(d jsonb)
returns boolean language sql stable security definer set search_path = ''
as $$
  select public.can_see(d) and not exists (
    select 1 from public.series s where s.id = d->>'sid' and not public.can_see(s.data));
$$;
revoke all on function public.can_see(jsonb), public.can_see_item(jsonb) from public, anon;
grant execute on function public.can_see(jsonb), public.can_see_item(jsonb) to authenticated, service_role;

-- ========== 權限（RLS） ==========
alter table public.members enable row level security;
alter table public.series  enable row level security;
alter table public.items   enable row level security;

drop policy if exists "members can read members" on public.members;
create policy "members can read members" on public.members
  for select to authenticated using (public.is_member());

drop policy if exists "members manage series" on public.series;
create policy "members manage series" on public.series
  for all to authenticated using (public.is_member() and public.can_see(data))
  with check (public.is_member() and public.can_see(data));

drop policy if exists "members manage items" on public.items;
create policy "members manage items" on public.items
  for all to authenticated using (public.is_member() and public.can_see_item(data))
  with check (public.is_member() and public.can_see_item(data));

-- 開放給 API 使用（新版 Supabase 預設不會自動開放新表；實際能讀寫哪些資料仍由上面的 RLS 決定）
grant usage on schema public to authenticated, service_role;
grant select on public.members to authenticated;
grant select, insert, update, delete on public.series, public.items to authenticated;
grant all on public.members, public.series, public.items to service_role;
grant execute on function public.is_member() to authenticated;

-- ========== 即時同步 ==========
do $$
begin
  begin
    alter publication supabase_realtime add table public.series;
  exception when duplicate_object then null;
  end;
  begin
    alter publication supabase_realtime add table public.items;
  exception when duplicate_object then null;
  end;
end $$;

-- ========== 封面圖片 ==========
-- 公開讀取（海報不是私人資料，網址是隨機的），只有成員可以上傳和刪除。
insert into storage.buckets (id, name, public)
values ('covers', 'covers', true)
on conflict (id) do update set public = true;

drop policy if exists "members read covers" on storage.objects;
create policy "members read covers" on storage.objects
  for select to authenticated using (bucket_id = 'covers' and public.is_member());

drop policy if exists "members upload covers" on storage.objects;
create policy "members upload covers" on storage.objects
  for insert to authenticated with check (bucket_id = 'covers' and public.is_member());

drop policy if exists "members delete covers" on storage.objects;
create policy "members delete covers" on storage.objects
  for delete to authenticated using (bucket_id = 'covers' and public.is_member());
