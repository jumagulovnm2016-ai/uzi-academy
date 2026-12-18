-- ============================================================================
-- Академия УЗИ — скрипт 9: напоминания курсантам (push-уведомления).
-- Нужны скрипты 01, 05 и 08. Запустить: SQL Editor → New query → вставить → Run.
-- Повторный запуск безопасен. После него установите функцию supabase/functions/push.
--
-- Автоматические напоминания (время Бишкека, час выбирает курсант):
--   access — до конца доступа осталось 3 дня или меньше (один раз на срок);
--   srs    — есть вопросы к повторению на сегодня;
--   gap    — курсант не заходил 3 дня и больше.
-- Ограничения: не больше 1 в день и 4 за 7 дней; не отправляются тем, кто сегодня уже
-- заходил; после 5 напоминаний подряд без единого захода — тишина, пока курсант не вернётся.
-- ============================================================================
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ключи и служебный секрет: браузеру недоступны, читает только серверная функция
create table if not exists public.push_config (
  id            int primary key default 1 check (id = 1),
  vapid_public  text,
  vapid_private jsonb,
  cron_secret   text not null default replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''),
  last_tick     timestamptz
);
insert into public.push_config (id) values (1) on conflict do nothing;

create table if not exists public.push_prefs (
  user_id  uuid primary key references public.profiles(id) on delete cascade,
  hour     int not null default 20 check (hour between 7 and 22)
);

-- адреса доставки: только настоящие службы push, чтобы функцию нельзя было направить на чужой сайт
create table if not exists public.push_subs (
  endpoint    text primary key check (length(endpoint) <= 1000 and endpoint ~
    '^https://(fcm\.googleapis\.com|([a-z0-9-]+\.)*push\.apple\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)*notify\.windows\.com)/'),
  user_id     uuid not null references public.profiles(id) on delete cascade,
  p256dh      text not null check (p256dh ~ '^[A-Za-z0-9_-]{87}$'),
  auth        text not null check (auth ~ '^[A-Za-z0-9_-]{22}$'),
  created_at  timestamptz not null default now()
);
create index if not exists push_subs_user_idx on public.push_subs (user_id);

create table if not exists public.push_log (
  id         bigint generated always as identity primary key,
  user_id    uuid not null references public.profiles(id) on delete cascade,
  kind       text not null check (kind in ('access', 'srs', 'gap', 'teacher', 'test')),
  day        date not null default (now() at time zone 'Asia/Bishkek')::date,
  title      text not null,
  sent_at    timestamptz not null default now(),
  ok         boolean not null default false,          -- служба push приняла сообщение
  opened_at  timestamptz                              -- курсант нажал на уведомление
);
create unique index if not exists push_log_one_a_day on public.push_log (user_id, day) where kind in ('access', 'srs', 'gap');
create index if not exists push_log_user_idx on public.push_log (user_id, sent_at desc);

alter table public.push_config enable row level security;
alter table public.push_prefs  enable row level security;
alter table public.push_subs   enable row level security;
alter table public.push_log    enable row level security;
revoke all on public.push_config, public.push_prefs, public.push_subs, public.push_log from anon, authenticated;
grant all on public.push_config, public.push_prefs, public.push_subs, public.push_log to service_role;

-- ---------- действия курсанта ----------
create or replace function public.push_state(p_endpoint text)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'on',   exists (select 1 from push_subs where user_id = auth.uid() and endpoint = p_endpoint),
    'hour', coalesce((select hour from push_prefs where user_id = auth.uid()), 20));
$$;

create or replace function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text)
returns void language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid();
begin
  if not is_active() then raise exception 'Доступ не активен'; end if;
  if exists (select 1 from profiles where id = me and role = 'student') then
    delete from push_subs where user_id = me and endpoint <> p_endpoint;      -- один аккаунт — одно устройство
  end if;
  insert into push_subs (endpoint, user_id, p256dh, auth) values (p_endpoint, me, p_p256dh, p_auth)
  on conflict (endpoint) do update set user_id = me, p256dh = excluded.p256dh, auth = excluded.auth, created_at = now();
  insert into push_prefs (user_id) values (me) on conflict do nothing;
end;
$$;

create or replace function public.push_unsubscribe(p_endpoint text)
returns void language sql security definer set search_path = public as $$
  delete from push_subs where user_id = auth.uid() and endpoint = p_endpoint;
$$;

-- вход курсанта на новом устройстве: прежнее больше не получает напоминаний
create or replace function public.push_only_this(p_endpoint text)
returns void language sql security definer set search_path = public as $$
  delete from push_subs s using profiles p
   where s.user_id = auth.uid() and p.id = s.user_id and p.role = 'student' and s.endpoint is distinct from p_endpoint;
$$;

create or replace function public.push_set_hour(p_hour int)
returns void language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return; end if;
  insert into push_prefs (user_id, hour) values (auth.uid(), p_hour)
  on conflict (user_id) do update set hour = excluded.hour;
end;
$$;

create or replace function public.push_opened(p_id bigint)
returns void language sql security definer set search_path = public as $$
  update push_log set opened_at = now() where id = p_id and user_id = auth.uid() and opened_at is null;
$$;

-- ---------- кому и что отправить в этот час ----------
-- карточки записывает браузер, поэтому неверная дата не должна останавливать рассылку всем
create or replace function public.push_ts(t text) returns timestamptz
language plpgsql stable as $$
begin return t::timestamptz; exception when others then return null; end;
$$;

-- p_now — только для проверки; отмечает напоминания в журнале и возвращает их для отправки
create or replace function public.push_claim(p_now timestamptz default now())
returns table (log_id bigint, user_id uuid, kind text, title text, body text, url text)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
  loc   timestamp := p_now at time zone 'Asia/Bishkek';
  today date := loc::date;
begin
  update push_config set last_tick = now() where id = 1;
  delete from push_log where sent_at < p_now - interval '180 days';
  return query
  with base as (
    select p.id, (p.access_until at time zone 'Asia/Bishkek')::date as until_day,
      greatest((select max(v.last_at) from visits v where v.user_id = p.id),
               (select max(a.finished_at) from attempts a where a.user_id = p.id and a.finished_at <= p_now),
               (select min(s.created_at) from push_subs s where s.user_id = p.id)) as seen
    from profiles p join push_prefs f on f.user_id = p.id
    where p.role = 'student' and p.status = 'active'
      and (p.access_until is null or p.access_until > p_now)
      and f.hour = extract(hour from loc)
      and exists (select 1 from push_subs s where s.user_id = p.id)
  ), facts as (
    select b.*, (b.seen at time zone 'Asia/Bishkek')::date as seen_day,
      (select count(*) from srs_cards c where c.user_id = b.id
        and push_ts(c.card ->> 'due') < ((today + 1)::timestamp at time zone 'Asia/Bishkek')) as due,
      (select count(*) from push_log l where l.user_id = b.id and l.kind in ('access', 'srs', 'gap')
        and l.day > today - 7) as week,
      (select count(*) from push_log l where l.user_id = b.id and l.kind in ('access', 'srs', 'gap')
        and l.sent_at > b.seen) as ignored,
      exists (select 1 from push_log l where l.user_id = b.id and l.kind = 'access'
        and l.day >= b.until_day - 3) as access_told
    from base b
  ), pick as (
    select f.*, case
      when f.until_day - today between 0 and 3 and not f.access_told then 'access'
      when f.seen_day >= today or f.week >= 4 or f.ignored >= 5 then null
      when f.due > 0 then 'srs'
      when today - f.seen_day >= 3 and not exists (select 1 from push_log l
           where l.user_id = f.id and l.kind = 'gap' and l.day > today - 3) then 'gap'
    end as k
    from facts f
  ), msg as (
    select id, k,
      case k when 'access' then 'Доступ скоро закончится' when 'srs' then 'Пора повторить' else 'Продолжим занятия?' end as t,
      case k when 'access' then 'Академия УЗИ открыта для вас до ' || to_char(until_day, 'DD.MM.YYYY') || '. Чтобы продлить доступ, напишите преподавателю.'
             when 'srs' then 'Вопросов к повторению на сегодня: ' || due || '.'
             else 'Вы не заходили ' || (today - seen_day) || ' дн. Начните с одного короткого теста.' end as b,
      case k when 'access' then 'account.html' when 'srs' then 'quiz.html?srs=1' else 'plan.html' end as u
    from pick where k is not null
  ), ins as (
    insert into push_log (user_id, kind, day, title, sent_at) select m.id, m.k, today, m.t, p_now from msg m
    on conflict do nothing returning push_log.id as lid, push_log.user_id as uid
  )
  select i.lid, m.id, m.k, m.t, m.b, m.u from ins i join msg m on m.id = i.uid;
end;
$$;

-- ---------- кабинет преподавателя ----------
create or replace function public.teacher_push_stats()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not is_teacher() then raise exception 'Только для преподавателя'; end if;
  return jsonb_build_object(
    'last_tick', (select last_tick from push_config where id = 1),
    'users', (select coalesce(jsonb_agg(distinct user_id), '[]') from push_subs),
    -- «зашли»: открыли сайт в течение суток после уведомления
    'kinds', (select coalesce(jsonb_agg(x), '[]') from (
      select l.kind, count(*) as sent, count(l.opened_at) as opened,
        count(*) filter (where exists (select 1 from visits v where v.user_id = l.user_id
          and (v.first_at between l.sent_at and l.sent_at + interval '1 day'
            or v.last_at between l.sent_at and l.sent_at + interval '1 day'))) as came
      from push_log l where l.ok and l.kind <> 'test' and l.sent_at > now() - interval '30 days' group by l.kind) x));
end;
$$;

-- ---------- права ----------
revoke all on function public.push_state(text), public.push_subscribe(text, text, text), public.push_unsubscribe(text),
  public.push_only_this(text), public.push_set_hour(int), public.push_opened(bigint), public.teacher_push_stats() from anon, public;
grant execute on function public.push_state(text), public.push_subscribe(text, text, text), public.push_unsubscribe(text),
  public.push_only_this(text), public.push_set_hour(int), public.push_opened(bigint), public.teacher_push_stats() to authenticated;
revoke all on function public.push_claim(timestamptz) from anon, authenticated, public;
grant execute on function public.push_claim(timestamptz) to service_role;

-- ---------- расписание: каждый час ----------
select cron.schedule('academy-push', '0 * * * *', $$
  select net.http_post(
    url     := 'https://smaeftsvppysiedbbxlm.supabase.co/functions/v1/push',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-push-secret', (select cron_secret from public.push_config where id = 1)),
    body    := '{"action":"tick"}'::jsonb,
    timeout_milliseconds := 60000);
$$);
