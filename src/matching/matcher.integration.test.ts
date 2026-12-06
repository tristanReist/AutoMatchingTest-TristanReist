import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseConfig, db } from '../database/db';
import { loadInvoiceCandidates, saveMatchDecisions } from '../database/matchingQueries';
import { runAutoMatching } from '../matcher';

const id = (value: number) => `00000000-0000-0000-0000-${String(value).padStart(12, '0')}`;

describe('matching against PostgreSQL', () => {
  const schema = `matching_test_${randomUUID().replaceAll('-', '')}`;
  const pool = new Pool({ ...databaseConfig, options: `-c search_path=${schema}` });
  const company = id(1);
  const otherCompany = id(2);
  const account = id(3);
  const otherAccount = id(4);
  const siren = '900997767';

  beforeAll(async () => {
    await db.query(`create schema ${schema}`);
    const migrations = new URL('../../migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort()) {
      await pool.query(await readFile(new URL(file, migrations), 'utf8'));
    }
  });

  afterAll(async () => {
    await pool.end();
    try {
      await db.query(`drop schema if exists ${schema} cascade`);
    } finally {
      await db.end();
    }
  });

  beforeEach(async () => {
    await pool.query('truncate transaction, buying_invoice, account, company');
    await pool.query('insert into company (id, siren) values ($1, $2), ($3, $4)', [company, siren, otherCompany, '900997768']);
    await pool.query('insert into account (id, company_id) values ($1, $2), ($3, $4)', [account, company, otherAccount, otherCompany]);
  });

  afterEach(() => vi.restoreAllMocks());

  const addPayment = (key: number, {
    amount = '-324.91', date = '2026-01-07', label = null, reference = null, accountId = account, linked = null, status = 'Booked',
  }: { amount?: string; date?: string | null; label?: string | null; reference?: string | null; accountId?: string; linked?: string | null; status?: string } = {}) =>
    pool.query('insert into transaction (id, account_id, amount, date, label, reference, matched_invoice_id, status) values ($1, $2, $3, $4, $5, $6, $7, $8)',
      [id(key), accountId, amount, date, label, reference, linked, status]);

  const addInvoice = (key: number, {
    net = '270.76', due = '2026-01-07', status = 'ToPay', tenant = company, deleted = null, reference = `INV-${key}`, supplier = null,
  }: { net?: string; due?: string | null; status?: string; tenant?: string; deleted?: string | null; reference?: string; supplier?: string | null } = {}) =>
    pool.query(`insert into buying_invoice (id, company_id, tax_free_total, vat_amount, due_date,
      invoice_status, deleted_at, invoice_number, supplier_name) values ($1, $2, $3, 54.15, $4, $5, $6, $7, $8)`,
      [id(key), tenant, net, due, status, deleted, reference, supplier]);

  async function paymentState(key: number) {
    const { rows } = await pool.query('select matched_invoice_id, matching_skip_reason from transaction where id = $1', [id(key)]);
    return rows[0];
  }

  it('returns exact candidate IDs for the company, amount, date window and eligibility rules', async () => {
    await addPayment(10);
    await addPayment(11, { amount: '324.91' });
    await addPayment(12, { linked: id(27) });
    await addPayment(13, { accountId: otherAccount });
    await addPayment(14, { date: null });
    await addPayment(15);
    await addPayment(16, { status: 'Pending', reference: 'INV-20' });
    await pool.query('update transaction set deleted_at = now() where id = $1', [id(15)]);
    await addInvoice(20, { due: '2026-01-04' });
    await addInvoice(21, { due: '2026-02-06' });
    await addInvoice(22, { due: '2026-01-03' });
    await addInvoice(23, { due: '2026-02-07' });
    await addInvoice(24, { net: '270.75' });
    await addInvoice(25, { status: 'Cancelled' });
    await addInvoice(26, { tenant: otherCompany });
    await addInvoice(27);
    await addInvoice(28, { deleted: '2026-01-01' });
    await addInvoice(29, { due: null });

    const client = await pool.connect();
    try {
      const rows = await loadInvoiceCandidates(client, company);
      expect(rows.map(row => [row.transaction_id, row.invoice_id, row.missing_date])).toEqual([
        [id(10), id(20), false],
        [id(10), id(21), false],
        [id(14), null, true],
        [id(16), id(20), false],
        [id(16), id(21), false],
      ]);
    } finally {
      client.release();
    }
  });

  it('rechecks eligibility before saving a previously selected match', async () => {
    await addPayment(10, { reference: 'INV-20' });
    await addPayment(11, { reference: 'INV-21' });
    await addInvoice(20);
    await addInvoice(21);
    const client = await pool.connect();
    try {
      const candidates = await loadInvoiceCandidates(client, company);
      expect(candidates.map(row => row.invoice_id)).toEqual([id(20), id(21), id(20), id(21)]);
      await pool.query('update transaction set deleted_at = now() where id = $1', [id(10)]);
      await pool.query("update buying_invoice set invoice_status = 'Cancelled' where id = $1", [id(21)]);
      expect(await saveMatchDecisions(client, company, [
        { transaction_id: id(10), invoice_id: id(20), reason: null },
        { transaction_id: id(11), invoice_id: id(21), reason: null },
      ])).toBe(0);
    } finally {
      client.release();
    }
    for (const key of [10, 11]) {
      expect(await paymentState(key)).toEqual({ matched_invoice_id: null, matching_skip_reason: null });
    }
  });

  it('records an empty candidate list and clears the reason when the invoice arrives', async () => {
    await addPayment(10, { reference: 'INV-20' });
    expect(await runAutoMatching(siren, pool)).toEqual({ matched: 0, considered: 1 });
    expect(await paymentState(10)).toEqual({ matched_invoice_id: null, matching_skip_reason: 'no_eligible_invoice' });

    await addInvoice(20);
    expect(await runAutoMatching(siren, pool)).toEqual({ matched: 1, considered: 1 });
    expect(await paymentState(10)).toEqual({ matched_invoice_id: id(20), matching_skip_reason: null });
  });

  it('saves a searchable skip reason, retries after a date correction and preserves a saved link', async () => {
    await addPayment(10, { date: null, reference: 'INV-20' });
    await addInvoice(20);
    expect(await runAutoMatching(siren, pool)).toEqual({ matched: 0, considered: 1 });
    expect(await paymentState(10)).toEqual({ matched_invoice_id: null, matching_skip_reason: 'missing_transaction_date' });

    await pool.query('update transaction set date = $2 where id = $1', [id(10), '2026-01-07']);
    expect(await runAutoMatching(siren, pool)).toEqual({ matched: 1, considered: 1 });
    await addInvoice(21);
    expect(await runAutoMatching(siren, pool)).toEqual({ matched: 0, considered: 0 });
    expect(await paymentState(10)).toEqual({ matched_invoice_id: id(20), matching_skip_reason: null });
  });

  it('records why a single candidate lacks evidence or contradicts the bank record', async () => {
    await addInvoice(20, { reference: 'F-2026-02027', supplier: 'Microsoft' });
    await addInvoice(21, { net: '1.00', supplier: 'Engie' });
    await addPayment(10, { label: 'PRLV SEPA ENGIE F-2026-00329', reference: 'F-2026-00329' });
    await addPayment(11, { label: 'PRLV SEPA ENGIE' });
    await addPayment(12, { label: 'PRLV SEPA' });
    await addPayment(13, { label: 'PRLV SEPA MICROSOFT', status: 'Pending' });

    expect(await runAutoMatching(siren, pool)).toEqual({ matched: 1, considered: 4 });
    expect(await paymentState(10)).toEqual({ matched_invoice_id: null, matching_skip_reason: 'contradicting_reference' });
    expect(await paymentState(11)).toEqual({ matched_invoice_id: null, matching_skip_reason: 'contradicting_supplier' });
    expect(await paymentState(12)).toEqual({ matched_invoice_id: null, matching_skip_reason: 'low_confidence' });
    expect(await paymentState(13)).toEqual({ matched_invoice_id: id(20), matching_skip_reason: null });
  });

  it('holds conflicting claims on one invoice for review', async () => {
    await addPayment(10, { reference: 'INV-20' });
    await addPayment(11, { reference: 'INV-20' });
    await addInvoice(20);
    expect(await runAutoMatching(siren, pool)).toEqual({ matched: 0, considered: 2 });
    for (const key of [10, 11]) {
      expect(await paymentState(key)).toEqual({ matched_invoice_id: null, matching_skip_reason: 'invoice_claim_conflict' });
    }
  });

  it('lets concurrent runs save a payment only once', async () => {
    await addPayment(10, { reference: 'INV-20' });
    await addInvoice(20);
    const summaries = await Promise.all([runAutoMatching(siren, pool), runAutoMatching(siren, pool)]);
    expect(summaries.map(summary => summary.matched).sort()).toEqual([0, 1]);
    expect(await paymentState(10)).toEqual({ matched_invoice_id: id(20), matching_skip_reason: null });
  });

  it('rejects a second invoice link from a writer outside the matcher', async () => {
    await addInvoice(20);
    await addPayment(10, { linked: id(20) });
    await addPayment(11);
    await expect(pool.query('update transaction set matched_invoice_id = $1 where id = $2', [id(20), id(11)]))
      .rejects.toMatchObject({ code: '23505', constraint: 'transaction_matched_invoice_unique' });
    expect(await paymentState(11)).toEqual({ matched_invoice_id: null, matching_skip_reason: null });
  });

  it('asks for a retry when another writer claims an invoice during matching', async () => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await addInvoice(20);
    await addPayment(10, { reference: 'INV-20' });
    await addPayment(11, { amount: '324.91' });
    const external = await pool.connect();
    try {
      await external.query('begin');
      await external.query('update transaction set matched_invoice_id = $1 where id = $2', [id(20), id(11)]);
      const { rows: [{ pid }] } = await external.query<{ pid: number }>('select pg_backend_pid() as pid');
      const run = runAutoMatching(siren, pool).then(result => ({ result }), error => ({ error }));
      try {
        // The matcher has read the invoice as free and is waiting to write its link.
        await expect.poll(async () => {
          const { rows: [{ waiting }] } = await pool.query<{ waiting: boolean }>(
            `select exists (select 1 from pg_stat_activity
             where $1 = any(pg_blocking_pids(pid)) and query like 'update transaction t%') as waiting`, [pid],
          );
          return waiting;
        }).toBe(true);
        await external.query('commit');
      } finally {
        await external.query('rollback');
      }
      const outcome = await run;
      if (!('error' in outcome)) throw new Error('Expected the matcher to reject the concurrent claim');
      expect(outcome.error).toMatchObject({ code: '23505', constraint: 'transaction_matched_invoice_unique' });
      expect(logError).toHaveBeenCalledExactlyOnceWith(
        `Another writer linked an invoice while matching SIREN ${siren}. Please retry.`, outcome.error,
      );
      expect(await paymentState(10)).toEqual({ matched_invoice_id: null, matching_skip_reason: null });
      expect(await paymentState(11)).toEqual({ matched_invoice_id: id(20), matching_skip_reason: null });
      expect(await runAutoMatching(siren, pool)).toEqual({ matched: 0, considered: 1 });
    } finally {
      external.release();
    }
  });

  it('reports the company lookup stage and throws the original lookup error', async () => {
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    await pool.query('update company set siren = $1 where id = $2', [siren, otherCompany]);
    await expect(runAutoMatching(siren, pool)).rejects.toThrow('Multiple companies share this SIREN');
    expect(logError).toHaveBeenCalledExactlyOnceWith(
      `Matching failed for SIREN ${siren} during company lookup`,
      expect.objectContaining({ message: 'Multiple companies share this SIREN' }),
    );
  });
});
