-- ============================================================================
-- 0050 — защита от повышения прав и подмены чужих данных
-- ============================================================================
--
-- ЧТО БЫЛО (проверка безопасности 08.12.2026). Политики RLS пускают
-- пользователя менять СВОЮ строку целиком, а какие колонки ему трогать
-- нельзя, должны были решать триггеры. Их в живой базе не было:
--
--   * protect_user_role (0003) писался для таблицы public.users, которой
--     в живой базе нет (§6.1 CLAUDE.md), — и не применился ни разу;
--   * enforce_offer_owner / enforce_product_owner (0006) — та же история.
--
-- Отсюда две критические дыры, обе подтверждены попыткой с откатом:
--
--   1. Любой вошедший мог выполнить
--        update profiles set role = 'admin', plan = 'pro' where id = <свой id>
--      и получить админку, бесплатный «Про» и доступ ко всем профилям.
--      Ключ для этого вшит в само приложение — он публичный по замыслу.
--   2. handle_new_user брал роль из данных регистрации, которые присылает
--      клиент: signUp(data: {role: 'admin'}) создавал администратора сразу.
--
-- И несколько меньших: поставщик мог сам себе поставить «проверен», тариф
-- «Про», снять блокировку, бесплатно поднять товар в топ, выставить цену
-- от имени чужой компании и нарисовать фальшивую «старую цену».
--
-- Следов использования не нашлось: администратор один, все подписки «Про»
-- подтверждены оплаченными заявками, чужих цен под чужими магазинами нет.
--
-- КАК УСТРОЕНО. Триггеры НЕ security definer — им нужен настоящий
-- current_user. Запрос из приложения идёт под ролью anon или
-- authenticated: только его и ограничиваем. Серверные функции
-- (become_supplier, promote_offer, admin_*) работают от владельца, задача
-- синхронизации цен — от service_role: для них ограничений нет. Это и
-- делает правило простым: менять служебные поля можно только через
-- функции, которые сами проверяют права.
-- ============================================================================

-- Запрос пришёл напрямую из приложения, и это не администратор.
create or replace function public.is_untrusted_writer()
returns boolean language sql stable
set search_path = public
as $$
  select current_user in ('anon', 'authenticated') and not public.is_admin();
$$;

-- ─────────────────────────── 1. Регистрация ───────────────────────────
-- Роль из данных регистрации принимаем только из безопасного списка.
-- «Поставщик» получает статус «на проверке» — одобряет администратор.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer
set search_path = public
as $$
declare
  wanted text := coalesce(new.raw_user_meta_data->>'role', 'designer');
  r text := case when wanted in ('buyer', 'designer', 'supplier')
                 then wanted else 'designer' end;
begin
  insert into public.profiles (id, role, status, full_name, company, city, phone, email)
  values (
    new.id,
    r,
    case when r = 'supplier' then 'pending' else 'approved' end,
    new.raw_user_meta_data->>'full_name',
    new.raw_user_meta_data->>'company',
    new.raw_user_meta_data->>'city',
    new.raw_user_meta_data->>'phone',
    new.email
  );
  return new;
end;
$$;

-- ─────────────────────────── 2. Профиль ───────────────────────────
-- Имя, город, телефон, аватар, настройки уведомлений — свои. Роль, статус,
-- тариф и привязка к компании — только через серверные функции.
create or replace function public.guard_profile()
returns trigger language plpgsql
set search_path = public
as $$
begin
  if not public.is_untrusted_writer() then
    return new;
  end if;
  if new.id is distinct from old.id
     or new.role is distinct from old.role
     or new.status is distinct from old.status
     or new.plan is distinct from old.plan
     or new.plan_until is distinct from old.plan_until
     or new.supplier_id is distinct from old.supplier_id
     or new.email is distinct from old.email
     or new.created_at is distinct from old.created_at then
    raise exception 'Эти поля профиля меняет только администратор'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_profile on public.profiles;
create trigger guard_profile before update on public.profiles
  for each row execute function public.guard_profile();

-- ─────────────────────────── 3. Компания ───────────────────────────
-- Описание, сайт, WhatsApp, адрес, логотип — свои. «Проверен», тариф,
-- блокировка, рейтинг и владелец — нет.
create or replace function public.guard_supplier()
returns trigger language plpgsql
set search_path = public
as $$
begin
  if not public.is_untrusted_writer() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.owner_id := auth.uid();
    new.verified := false;
    new.verified_at := null;
    new.plan := 'free';
    new.plan_until := null;
    new.rating := 0;
    new.blocked_until := null;
    new.blocked_at := null;
    new.block_reason := null;
    new.status := 'active';
    return new;
  end if;
  if new.id is distinct from old.id
     or new.owner_id is distinct from old.owner_id
     or new.status is distinct from old.status
     or new.plan is distinct from old.plan
     or new.plan_until is distinct from old.plan_until
     or new.verified is distinct from old.verified
     or new.verified_at is distinct from old.verified_at
     or new.rating is distinct from old.rating
     or new.blocked_until is distinct from old.blocked_until
     or new.blocked_at is distinct from old.blocked_at
     or new.block_reason is distinct from old.block_reason then
    raise exception 'Эти поля компании меняет только администратор'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_supplier on public.suppliers;
create trigger guard_supplier before insert or update on public.suppliers
  for each row execute function public.guard_supplier();

-- ─────────────────────────── 4. Цены ───────────────────────────
-- Цена — только от своей компании. Продвижение — только через
-- promote_offer (он списывает буст). «Старая цена» — только из истории:
-- её ставит offers_track_price при настоящем изменении цены, иначе
-- поставщик мог бы нарисовать зачёркнутую цену, которой не было.
create or replace function public.guard_offer()
returns trigger language plpgsql
set search_path = public
as $$
begin
  if not public.is_untrusted_writer() then
    return new;
  end if;
  if not exists (select 1 from public.suppliers s
                  where s.id = new.supplier_id and s.owner_id = auth.uid()) then
    raise exception 'Цену можно выставить только от своей компании'
      using errcode = '42501';
  end if;
  new.owner_id := auth.uid();
  if tg_op = 'INSERT' then
    new.promoted_until := null;
    new.prev_price := null;
  else
    new.promoted_until := old.promoted_until;
    if new.price is not distinct from old.price then
      new.prev_price := old.prev_price;
    end if;
  end if;
  return new;
end;
$$;

-- Имя начинается на «guard», чтобы срабатывать раньше offers_track_price:
-- BEFORE-триггеры одной таблицы идут по алфавиту.
drop trigger if exists guard_offer on public.offers;
create trigger guard_offer before insert or update on public.offers
  for each row execute function public.guard_offer();

-- ─────────────────────────── 5. Товары ───────────────────────────
-- Название, описание, характеристики — свои. Рейтинг считается из
-- отзывов, источник и отметка проверки ставятся сервером.
create or replace function public.guard_product()
returns trigger language plpgsql
set search_path = public
as $$
begin
  if not public.is_untrusted_writer() then
    return new;
  end if;
  if tg_op = 'INSERT' then
    new.owner_id := auth.uid();
    new.rating := 0;
    new.source := 'supplier';
    new.verified_at := null;
    new.verified_by := null;
    new.kaspi_id := null;
    return new;
  end if;
  if new.id is distinct from old.id
     or new.owner_id is distinct from old.owner_id
     or new.rating is distinct from old.rating
     or new.source is distinct from old.source
     or new.verified_at is distinct from old.verified_at
     or new.verified_by is distinct from old.verified_by
     or new.kaspi_id is distinct from old.kaspi_id then
    raise exception 'Эти поля товара меняет только администратор'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists guard_product on public.products;
create trigger guard_product before insert or update on public.products
  for each row execute function public.guard_product();

-- ─────────────────── 6. Заявки на тариф и буст ───────────────────
-- Раньше политика «ALL» давала менять свою заявку после подачи: например,
-- увеличить количество бустов уже после того, как администратор её
-- увидел. Теперь пользователь заявку подаёт и видит, но не меняет и не
-- удаляет. Буст заказывается через order_boost — он работает от владельца
-- и этих политик не касается.
drop policy if exists subscription_requests_own on public.subscription_requests;
drop policy if exists subscription_requests_own_read on public.subscription_requests;
drop policy if exists subscription_requests_own_insert on public.subscription_requests;
create policy subscription_requests_own_read on public.subscription_requests
  for select to authenticated using (auth.uid() = user_id);
create policy subscription_requests_own_insert on public.subscription_requests
  for insert to authenticated
  with check (auth.uid() = user_id and status = 'new');

drop policy if exists boost_orders_own on public.boost_orders;
drop policy if exists boost_orders_own_read on public.boost_orders;
create policy boost_orders_own_read on public.boost_orders
  for select to authenticated using (auth.uid() = user_id);

-- ─────────────────────────── 7. Файлы ───────────────────────────
-- Бакеты публичные на чтение. Без ограничений любой вошедший мог положить
-- в свою папку файл любого размера и типа — например, HTML-страницу, и
-- раздавать её с нашего адреса. Приложение загружает только JPEG и PNG.
update storage.buckets
   set file_size_limit = 10 * 1024 * 1024,
       allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp']
 where id in ('product-images', 'avatars', 'category-images');
