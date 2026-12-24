-- ============================================================================
-- Академия УЗИ — скрипт 10: закрытое хранилище тестов, задач и руководств.
-- Файлы отдаёт только сервер и только вошедшему курсанту с действующим сроком
-- (правило is_active из скрипта 5). Загружает и удаляет файлы только преподаватель.
-- Запустить один раз: SQL Editor → New query → вставить → Run.
-- После этого: teacher.html → «Закрытое хранилище» → «Перенести материалы».
-- ============================================================================
insert into storage.buckets (id, name, public, file_size_limit)
values ('materials', 'materials', false, 20971520)
on conflict (id) do update set public = false, file_size_limit = 20971520;

drop policy if exists materials_read   on storage.objects;
drop policy if exists materials_insert on storage.objects;
drop policy if exists materials_update on storage.objects;
drop policy if exists materials_delete on storage.objects;

create policy materials_read on storage.objects for select to authenticated
  using (bucket_id = 'materials' and (select public.is_active()));
create policy materials_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'materials' and (select public.is_teacher()));
create policy materials_update on storage.objects for update to authenticated
  using (bucket_id = 'materials' and (select public.is_teacher()))
  with check (bucket_id = 'materials' and (select public.is_teacher()));
create policy materials_delete on storage.objects for delete to authenticated
  using (bucket_id = 'materials' and (select public.is_teacher()));
