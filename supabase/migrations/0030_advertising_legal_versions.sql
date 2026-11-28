-- Publish the versions associated with the optional Adsterra display ads.
begin;

update private.legal_documents
set version = '2026-11-28', effective_date = '2026-11-28', updated_at = now()
where doc = 'terms' and version < '2026-11-28';

update private.legal_documents
set version = '2026-11-28', effective_date = '2026-11-28', updated_at = now()
where doc = 'privacy' and version < '2026-11-28';

commit;
