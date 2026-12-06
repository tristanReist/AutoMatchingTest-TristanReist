import type { Pool, PoolClient } from 'pg';
import { db, inTransaction } from './database/db';
import {
  findCompanyIds, isConcurrentInvoiceClaim, loadInvoiceCandidates, loadSupplierNames, saveMatchDecisions,
} from './database/matchingQueries';
import { decideMatches } from './matching/selection';

async function resolveCompanyId(client: PoolClient, siren: string): Promise<string> {
  const companyIds = await findCompanyIds(client, siren);
  if (companyIds.length === 0) throw new Error('Company not found');
  if (companyIds.length > 1) throw new Error('Multiple companies share this SIREN');
  return companyIds[0];
}

function reportMatchingError(siren: string, stage: string, cause: unknown): void {
  if (isConcurrentInvoiceClaim(cause)) {
    console.error(`Another writer linked an invoice while matching SIREN ${siren}. Please retry.`, cause);
    return;
  }
  console.error(`Matching failed for SIREN ${siren} during ${stage}`, cause);
}

export async function runAutoMatching(companySiren: string, pool: Pool = db) {
  let stage = 'starting database transaction';
  try {
    return await inTransaction(pool, async client => {
      stage = 'company lookup';
      const companyId = await resolveCompanyId(client, companySiren);

      stage = 'candidate selection';
      const invoiceCandidates = await loadInvoiceCandidates(client, companyId);
      const supplierNames = await loadSupplierNames(client, companyId);
      const decisions = decideMatches(invoiceCandidates, supplierNames);

      stage = 'saving matches';
      const matched = await saveMatchDecisions(client, companyId, decisions);
      stage = 'committing results';
      return { matched, considered: decisions.length };
    });
  } catch (error) {
    reportMatchingError(companySiren, stage, error);
    throw error;
  }
}
