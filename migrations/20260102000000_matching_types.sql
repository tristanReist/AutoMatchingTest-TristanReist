do $$
begin
  if exists (
    select 1 from buying_invoice
    where nullif(btrim(due_date), '') is not null
      and btrim(due_date) !~ '^\d{4}-\d{2}-\d{2}$'
  ) then
    raise exception 'Invoice due dates must be ISO dates before migrating';
  end if;

  if exists (
    select 1 from transaction
    where matched_invoice_id is not null
    group by matched_invoice_id having count(*) > 1
  ) then
    raise exception 'Review existing duplicate invoice links before enforcing one payment per invoice';
  end if;
end $$;

alter table buying_invoice
  alter column due_date type date using nullif(btrim(due_date), '')::date,
  alter column tax_free_total type numeric(18, 2) using tax_free_total::text::numeric,
  alter column vat_amount type numeric(18, 2) using vat_amount::text::numeric;

alter table transaction
  alter column amount type numeric(18, 2) using amount::text::numeric,
  add column matching_skip_reason text;

create unique index transaction_matched_invoice_unique on transaction (matched_invoice_id)
  where matched_invoice_id is not null;
