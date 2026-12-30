-- 豆豆的更新通知：App 或後台新增作品、開始看、看完時，停手 5 分鐘後合併成一則發到群組。
-- 用法：Supabase 後台 → SQL Editor → 貼上整份 → Run。重複執行不會出錯。
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- 設定（notify_target：要通知的群組，由 #通知開 寫入）
create table if not exists public.bot_settings (
  key   text primary key,
  value text not null
);
-- 等著通知的更新
create table if not exists public.notify_queue (
  id      bigint generated always as identity primary key,
  item_id text not null,
  kind    text not null check (kind in ('add','watching','done')),
  who     uuid,
  at      timestamptz not null default now()
);
-- 只有機器人能碰，登入 App 的人和外人都讀不到
alter table public.bot_settings enable row level security;
alter table public.notify_queue enable row level security;
revoke all on public.bot_settings, public.notify_queue from anon, authenticated;
grant select, insert, update, delete on public.bot_settings to service_role;

create or replace function public.norm_status(s text)
returns text language sql immutable set search_path = ''
as $$
  select case when s = 'waiting' then 'done'
              when s in ('watching','plan','done','dropped','skip') then s
              else 'watching' end;
$$;

-- 某個人對這部作品的狀態（各自記進度的看自己的，否則看共用的）
create or replace function public.item_status(d jsonb, who uuid)
returns text language sql immutable set search_path = ''
as $$
  select public.norm_status(case when coalesce((d->>'split')::boolean, false)
    then coalesce(d->'per'->(who::text)->>'status', d->>'status')
    else d->>'status' end);
$$;

-- 設成「只有我看得到」的作品（自己或整個系列），不通知
create or replace function public.is_hidden(d jsonb)
returns boolean language sql stable security definer set search_path = ''
as $$
  select coalesce(d->>'hidden', '') <> '' or exists (
    select 1 from public.series s where s.id = d->>'sid' and coalesce(s.data->>'hidden', '') <> '');
$$;
revoke all on function public.is_hidden(jsonb) from public, anon, authenticated;

create or replace function public.queue_notification()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare
  u uuid;
  st text;
begin
  -- 在群組用指令改的，豆豆當場就回覆了，不用再通知
  if coalesce(current_setting('role', true), '') = 'service_role' then return null; end if;
  if not exists (select 1 from public.bot_settings where key = 'notify_target') then return null; end if;
  if public.is_hidden(new.data) then return null; end if;

  if tg_op = 'INSERT' then
    -- 刪掉舊作品後按「復原」不算新增
    if coalesce((new.data->>'created')::numeric, 9e15) > extract(epoch from now() - interval '1 day') * 1000 then
      insert into public.notify_queue(item_id, kind, who) values (new.id, 'add', new.updated_by);
    end if;
  elsif coalesce((new.data->>'split')::boolean, false) then
    for u in select k::uuid from jsonb_object_keys(coalesce(new.data->'per', '{}'::jsonb)) k loop
      st := public.item_status(new.data, u);
      if st in ('watching','done') and st is distinct from public.item_status(old.data, u) then
        insert into public.notify_queue(item_id, kind, who) values (new.id, st, u);
      end if;
    end loop;
  else
    st := public.item_status(new.data, new.updated_by);
    if st in ('watching','done') and st is distinct from public.item_status(old.data, new.updated_by) then
      insert into public.notify_queue(item_id, kind, who) values (new.id, st, new.updated_by);
    end if;
  end if;
  return null;
exception when others then
  -- 通知出問題也不能擋住存檔
  raise warning 'queue_notification: %', sqlerrm;
  return null;
end;
$$;
drop trigger if exists items_notify on public.items;
create trigger items_notify after insert or update on public.items
  for each row execute function public.queue_notification();

-- 停手 5 分鐘，或第一筆等了 30 分鐘，就可以發了
create or replace function public.notify_due()
returns boolean language sql stable security definer set search_path = ''
as $$
  select coalesce(max(at) < now() - interval '5 minutes' or min(at) < now() - interval '30 minutes', false)
  from public.notify_queue;
$$;

-- 取出要發的內容並清空；時間還沒到就回傳空的（所以外人亂呼叫也不會有事）
create or replace function public.take_notifications()
returns jsonb language plpgsql volatile security definer set search_path = ''
as $$
declare
  target text;
  rows jsonb;
begin
  perform pg_advisory_xact_lock(4582026);
  if not public.notify_due() then return null; end if;
  select value into target from public.bot_settings where key = 'notify_target';
  with taken as (delete from public.notify_queue where id > 0 returning *),
  uniq as (
    select item_id, kind, who, min(id) id from taken group by item_id, kind, who
  ),
  live as (
    select q.*, i.data, public.item_status(i.data, q.who) st
    from uniq q join public.items i on i.id = q.item_id
    where not public.is_hidden(i.data) -- 排隊等通知時才改成隱藏的
  )
  select jsonb_agg(jsonb_build_object(
      'kind', l.kind, 'who', coalesce(m.name, ''), 'title', l.data->>'title', 'type', l.data->>'type',
      'status', l.st, 'sid', l.data->>'sid', 'series', s.data->>'title') order by l.id)
    into rows
  from live l
  left join public.members m on m.user_id = l.who
  left join public.series s on s.id = l.data->>'sid'
  where l.kind = 'add'
     or (l.kind = l.st and not exists (
          select 1 from live a where a.item_id = l.item_id and a.kind = 'add' and a.who is not distinct from l.who));
  if target is null or rows is null then return null; end if;
  return jsonb_build_object('target', target, 'rows', rows);
end;
$$;

-- 每分鐘看一次，有東西該發才叫醒機器人
create or replace function public.notify_tick()
returns void language plpgsql security definer set search_path = ''
as $$
begin
  if public.notify_due() then
    perform net.http_post(
      url := 'https://jytlubiozorsdnssfxae.supabase.co/functions/v1/line-webhook?flush=1',
      body := '{}'::jsonb, timeout_milliseconds := 15000);
  end if;
end;
$$;

revoke all on function public.queue_notification(), public.notify_due(), public.take_notifications(), public.notify_tick()
  from public, anon, authenticated;
grant execute on function public.take_notifications() to service_role;

select cron.schedule('watchlog-notify', '* * * * *', 'select public.notify_tick()');
select cron.schedule('watchlog-cron-cleanup', '17 19 * * *', $c$delete from cron.job_run_details where end_time < now() - interval '3 days'$c$);
