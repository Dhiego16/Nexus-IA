-- PDV Kactu's — migração 20270102000009: importação do SHOficina
-- vence número livre de OS manual excluída (02/01/2027, OS 10544).
--
-- O que aconteceu: a 10544 foi OS de teste criada à mão no PDV e
-- excluída pelo Dono, então o número entrou na fila de
-- reaproveitamento (migração 000006). Depois o SHOficina criou a OS
-- 10544 de verdade, mas ela não subiu para o PDV: a sincronização já
-- tinha baseline dela (passada anterior, quando o número estava
-- ocupado pela de teste) e a trava anti-ressurreição pulava a OS
-- para sempre, achando que tinha sido apagada de propósito.
--
-- Regra nova: número livre vindo de OS MANUAL excluída (auditoria
-- order_deleted sem legacy_id) não barra a importação — a OS real do
-- SHOficina com esse número entra, e o gatilho da 000006 tira o
-- número da fila no insert. OS importada excluída de propósito
-- (auditoria com legacy_id) continua sem ressuscitar: o número dela
-- não sai nesta lista.
--
-- Esta função só LISTA os números livres de origem manual para a
-- tela passar à mescla (mergeShofSync); quem importa é a
-- sincronização de sempre, sem duplicar (número é único no banco).
begin;

create or replace function public.free_order_numbers_for_import()
returns int[]
language plpgsql security definer stable
set search_path = ''
as $$
declare
  v_numbers int[];
begin
  if not private.is_staff() then
    raise exception 'not_staff' using errcode = '42501';
  end if;
  select coalesce(array_agg(f.number order by f.seq), '{}'::int[])
    into v_numbers
    from private.free_order_numbers f
   where f.data_epoch = (select c.data_epoch from public.counters c where c.id = 1)
     and not exists (select 1 from public.orders o where o.number = f.number)
     and exists (
       select 1 from private.audit_log a
        where a.action = 'order_deleted'
          and (a.detail ->> 'number')::int = f.number
          and coalesce(a.detail ->> 'legacy_id', '') = ''
     )
     and not exists (
       select 1 from private.audit_log a
        where a.action = 'order_deleted'
          and (a.detail ->> 'number')::int = f.number
          and coalesce(a.detail ->> 'legacy_id', '') <> ''
     );
  return v_numbers;
end $$;
revoke all on function public.free_order_numbers_for_import() from public, anon;
grant execute on function public.free_order_numbers_for_import() to authenticated, service_role;

commit;
