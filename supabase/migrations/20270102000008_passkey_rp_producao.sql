-- Produção do PDV é a Cloudflare desde 01/01/2027 e o projeto
-- Vercel foi excluído. O padrão antigo da coluna apontava para o
-- endereço morto; chave nova sem rp_id explícito nascia errada.
alter table public.passkey_credentials
  alter column rp_id set default 'kactus-pdv.cj22233333.workers.dev';

comment on column public.passkey_credentials.rp_id is
  'Domínio (RP ID) onde a chave de acesso foi cadastrada. Passkey não atravessa domínio; endereço antigo da Vercel foi excluído em 01/01/2027 e não aprova mais nada.';
