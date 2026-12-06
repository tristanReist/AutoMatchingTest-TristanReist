import { DatabaseError, type PoolClient } from 'pg';
import type { InvoiceCandidateRow, MatchUpdate } from '../matching/matchingTypes';

export async function findCompanyIds(client: PoolClient, siren: string): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    'select id from company where siren = $1 limit 2', [siren],
  );
  return rows.map(({ id }) => id);
}

export function isConcurrentInvoiceClaim(error: unknown): boolean {
  return error instanceof DatabaseError && error.code === '23505'
    && error.constraint === 'transaction_matched_invoice_unique';
}

export async function loadInvoiceCandidates(
  client: PoolClient,
  companyId: string,
): Promise<InvoiceCandidateRow[]> {
  const { rows } = await client.query<InvoiceCandidateRow>(
    `select t.id as transaction_id, t.label, t.reference, t.date is null as missing_date,
            i.id as invoice_id, i.invoice_number, i.supplier_name
     from transaction t
     join account a on a.id = t.account_id
     left join buying_invoice i on i.company_id = a.company_id
       and i.deleted_at is null and i.invoice_status is distinct from 'Cancelled'
       and i.tax_free_total + i.vat_amount = -t.amount
       and i.due_date between t.date - 3 and t.date + 30
       and not exists (select 1 from transaction linked where linked.matched_invoice_id = i.id)
     where a.company_id = $1
       and t.amount < 0 and t.deleted_at is null and t.matched_invoice_id is null
       and t.status is distinct from 'Pending'
     order by t.id, i.id`,
    [companyId],
  );
  return rows;
}

export async function loadSupplierNames(client: PoolClient, companyId: string): Promise<string[]> {
  const { rows } = await client.query<{ supplier_name: string }>(
    `select distinct supplier_name from buying_invoice
     where company_id = $1 and deleted_at is null and supplier_name is not null`,
    [companyId],
  );
  return rows.map(({ supplier_name }) => supplier_name);
}

export async function saveMatchDecisions(
  client: PoolClient,
  companyId: string,
  decisions: MatchUpdate[],
): Promise<number> {
  if (decisions.length === 0) return 0;

  // The bank feed or an invoice writer may have changed eligibility since candidate selection.
  const { rows } = await client.query<{ matched_invoice_id: string | null }>(
    `update transaction t
     set matched_invoice_id = d.invoice_id, matching_skip_reason = d.reason
     from jsonb_to_recordset($2::jsonb) d(transaction_id uuid, invoice_id uuid, reason text), account a
     where t.id = d.transaction_id and t.account_id = a.id and a.company_id = $1
       and t.matched_invoice_id is null and t.amount < 0 and t.deleted_at is null
       and t.status is distinct from 'Pending'
       and (d.reason is distinct from 'missing_transaction_date' or t.date is null)
       and (d.invoice_id is not null or t.matching_skip_reason is distinct from d.reason)
       and (d.invoice_id is null or exists (
         select 1 from buying_invoice i where i.id = d.invoice_id and i.company_id = $1
           and i.deleted_at is null and i.invoice_status is distinct from 'Cancelled'
           and i.tax_free_total + i.vat_amount = -t.amount
           and i.due_date between t.date - 3 and t.date + 30
           and not exists (select 1 from transaction linked where linked.matched_invoice_id = i.id)
       ))
     returning t.matched_invoice_id`,
    [companyId, JSON.stringify(decisions)],
  );
  return rows.filter(row => row.matched_invoice_id !== null).length;
}
