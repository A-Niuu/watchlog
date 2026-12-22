-- 豆豆的生活功能：購物清單、待辦事項、紀念日倒數、行程小幫手。
-- 用法：Supabase 後台 → SQL Editor → 貼上整份 → Run。重複執行不會出錯。
create table if not exists public.shopping (
  id      bigint generated always as identity primary key,
  name    text not null,
  done    boolean not null default false,
  by_user uuid,
  at      timestamptz not null default now(),
  done_at timestamptz
);
-- list：shop 購物清單、todo 待辦事項
alter table public.shopping add column if not exists list text not null default 'shop' check (list in ('shop','todo'));
-- kind：birthday 生日、day 紀念日（每年）、once 只有一次的倒數。has_year = false 表示沒記年份
create table if not exists public.special_days (
  id       bigint generated always as identity primary key,
  name     text not null,
  d        date not null,
  has_year boolean not null default true,
  kind     text not null default 'day' check (kind in ('birthday','day','once'))
);
create table if not exists public.special_day_reminders (
  day_id bigint not null references public.special_days(id) on delete cascade,
  occ    date not null,
  lead   int not null,
  primary key (day_id, occ, lead)
);
create table if not exists public.trips (
  id      bigint generated always as identity primary key,
  name    text not null,
  start_d date not null,
  end_d   date not null check (end_d >= start_d)
);
create table if not exists public.trip_plans (
  id      bigint generated always as identity primary key,
  trip_id bigint not null references public.trips(id) on delete cascade,
  d       date not null,
  t       text check (t ~ '^[0-2][0-9]:[0-5][0-9]$'),
  note    text not null
);

-- sheet：連結的 Google 試算表（檔案ID:分頁ID）；src：chat 在群組加的、sheet 從試算表讀來的
alter table public.trips add column if not exists sheet text;
alter table public.trip_plans add column if not exists src text not null default 'chat' check (src in ('chat','sheet'));

-- 只有機器人能碰，登入 App 的人和外人都讀不到
alter table public.shopping enable row level security;
alter table public.special_days enable row level security;
alter table public.special_day_reminders enable row level security;
alter table public.trips enable row level security;
alter table public.trip_plans enable row level security;
revoke all on public.shopping, public.special_days, public.special_day_reminders, public.trips, public.trip_plans from anon, authenticated;
grant select, insert, update, delete on public.shopping, public.special_days, public.special_day_reminders, public.trips, public.trip_plans to service_role;

-- 用試算表的內容整批換掉上次讀到的，群組裡加的不動
create or replace function public.replace_sheet_plans(p_trip bigint, p_rows jsonb)
returns void language plpgsql set search_path = ''
as $$
begin
  perform pg_advisory_xact_lock(4582028, p_trip::int);
  delete from public.trip_plans where trip_id = p_trip and src = 'sheet';
  insert into public.trip_plans(trip_id, d, t, note, src)
  select p_trip, (x->>'d')::date, x->>'t', x->>'note', 'sheet'
  from jsonb_array_elements(p_rows) with ordinality r(x, o) order by o;
end;
$$;
revoke all on function public.replace_sheet_plans(bigint, jsonb) from public, anon, authenticated;
grant execute on function public.replace_sheet_plans(bigint, jsonb) to service_role;

-- 下一次是哪一天（2/29 在平年算 2/28）
create or replace function public.next_occurrence(d date, kind text, today date)
returns date language sql immutable set search_path = ''
as $$
  select case when kind = 'once' or d >= today then d else (
    select min(x) from (
      select (d + make_interval(years => y - extract(year from d)::int))::date x
      from generate_series(extract(year from today)::int, extract(year from today)::int + 1) y
    ) s where x >= today) end;
$$;

-- 紀念日清單，照接下來的先後排；過了的單次倒數不列
create or replace function public.list_special_days()
returns table (id bigint, name text, kind text, d date, next date, days_left int, years int)
language sql stable set search_path = ''
as $$
  select s.id, s.name, s.kind, s.d, s.n, s.n - s.today,
         case when s.has_year and s.kind <> 'once' then (extract(year from s.n) - extract(year from s.d))::int end
  from (
    select x.*, public.next_occurrence(x.d, x.kind, x.today) n
    from (select sd.*, (now() at time zone 'Asia/Taipei')::date today from public.special_days sd) x
  ) s
  where s.n >= s.today order by s.n, s.id;
$$;

-- 7 天前和前一天提醒；台灣時間早上 9 點到晚上 9 點之間才發
create or replace function public.reminders_due()
returns table (day_id bigint, occ date, lead int)
language sql stable security definer set search_path = ''
as $$
  select l.id, l.next, l.days_left from public.list_special_days() l
  where l.days_left in (7, 1)
    and (now() at time zone 'Asia/Taipei')::time between '09:00' and '21:00'
    and exists (select 1 from public.bot_settings where key = 'remind_target')
    and not exists (select 1 from public.special_day_reminders r where r.day_id = l.id and r.occ = l.next and r.lead = l.days_left);
$$;

-- 取出要提醒的並記下已經發過（所以外人亂呼叫也不會重複發）
create or replace function public.take_reminders()
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare
  rows jsonb;
begin
  perform pg_advisory_xact_lock(4582027);
  with ins as (
    insert into public.special_day_reminders(day_id, occ, lead)
    select r.day_id, r.occ, r.lead from public.reminders_due() r
    on conflict do nothing returning day_id
  )
  select jsonb_agg(to_jsonb(l) order by l.days_left, l.id) into rows
  from public.list_special_days() l where l.id in (select day_id from ins);
  if rows is null then return null; end if;
  return jsonb_build_object('target', (select value from public.bot_settings where key = 'remind_target'), 'rows', rows);
end;
$$;

create or replace function public.remind_tick()
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if exists (select 1 from public.reminders_due()) then
    perform net.http_post(
      url := 'https://jytlubiozorsdnssfxae.supabase.co/functions/v1/line-webhook?remind=1',
      body := '{}'::jsonb, timeout_milliseconds := 15000);
  end if;
end;
$$;

revoke all on function public.next_occurrence(date, text, date), public.list_special_days(), public.reminders_due(), public.take_reminders(), public.remind_tick()
  from public, anon, authenticated;
grant execute on function public.next_occurrence(date, text, date), public.list_special_days(), public.take_reminders() to service_role;

-- 每小時的第 1 分鐘看一次（台灣 9 點那次就會發，後面是補漏）
select cron.schedule('watchlog-remind', '1 1-12 * * *', 'select public.remind_tick()');
