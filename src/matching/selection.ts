import type { InvoiceCandidateRow, MatchDecision, MatchUpdate } from './matchingTypes';

function normalizeReference(reference: string | null): string {
  return reference?.trim().toUpperCase() ?? '';
}

function findInvoiceReferences(
  invoiceCandidates: InvoiceCandidateRow[], label: string | null, reference: string | null,
): string[] {
  const invoiceNumbers = new Set(invoiceCandidates.map(row => normalizeReference(row.invoice_number)));
  const tokens: string[] = label?.toUpperCase().match(/[\p{L}\p{N}]+(?:[-/._][\p{L}\p{N}]+)*/gu) ?? [];
  const references = new Set(tokens.filter(token => invoiceNumbers.has(token) || /^F-\d{4}-\d+$/.test(token)));
  const structuredReference = normalizeReference(reference);
  if (structuredReference) references.add(structuredReference);
  return [...references];
}

function normalizeSupplierName(value: string | null): string {
  return value?.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim() ?? '';
}

function findMentionedSuppliers(label: string | null, supplierNames: Set<string>): string[] {
  const words = ` ${normalizeSupplierName(label)} `;
  const mentioned = [...supplierNames].filter(name => words.includes(` ${name} `));
  return mentioned.filter(name => !mentioned.some(other => other !== name && ` ${other} `.includes(` ${name} `)));
}

function selectMatch(rows: InvoiceCandidateRow[], supplierNames: Set<string>): MatchDecision {
  const [payment] = rows;
  if (payment.missing_date) return { invoice_id: null, reason: 'missing_transaction_date' };

  const invoiceCandidates = rows.filter(row => row.invoice_id !== null);
  if (invoiceCandidates.length === 0) return { invoice_id: null, reason: null };

  const references = findInvoiceReferences(invoiceCandidates, payment.label, payment.reference);
  const [reference] = references;
  const referenced = reference
    ? invoiceCandidates.filter(row => normalizeReference(row.invoice_number) === reference)
    : invoiceCandidates;
  if (references.length > 1 || referenced.length === 0) {
    return { invoice_id: null, reason: 'contradicting_reference' };
  }

  const suppliers = findMentionedSuppliers(payment.label, supplierNames);
  const [supplier] = suppliers;
  const supported = supplier
    ? referenced.filter(row => normalizeSupplierName(row.supplier_name) === supplier)
    : referenced;
  if (suppliers.length > 1 || supported.length === 0) {
    return { invoice_id: null, reason: 'contradicting_supplier' };
  }
  if (supported.length > 1) return { invoice_id: null, reason: 'ambiguous_match' };
  if (!reference && !supplier) return { invoice_id: null, reason: 'low_confidence' };
  return { invoice_id: supported[0].invoice_id, reason: null };
}

function holdInvoiceConflicts(decisions: MatchUpdate[]): void {
  const claims = new Map<string, MatchUpdate[]>();
  for (const decision of decisions) {
    if (!decision.invoice_id) continue;
    const sameInvoice = claims.get(decision.invoice_id) ?? [];
    sameInvoice.push(decision);
    claims.set(decision.invoice_id, sameInvoice);
  }
  for (const sameInvoice of claims.values()) {
    if (sameInvoice.length < 2) continue;
    for (const decision of sameInvoice) {
      decision.invoice_id = null;
      decision.reason = 'invoice_claim_conflict';
    }
  }
}

function groupInvoiceCandidatesByTransaction(rows: InvoiceCandidateRow[]): Map<string, InvoiceCandidateRow[]> {
  const groups = new Map<string, InvoiceCandidateRow[]>();
  for (const row of rows) {
    const group = groups.get(row.transaction_id) ?? [];
    group.push(row);
    groups.set(row.transaction_id, group);
  }
  return groups;
}

export function decideMatches(rows: InvoiceCandidateRow[], supplierNames: string[]): MatchUpdate[] {
  const knownSuppliers = new Set(supplierNames.map(normalizeSupplierName).filter(Boolean));
  const groups = groupInvoiceCandidatesByTransaction(rows);
  const decisions = Array.from(groups, ([transactionId, group]) => ({
    transaction_id: transactionId,
    ...selectMatch(group, knownSuppliers),
  }));
  holdInvoiceConflicts(decisions);
  return decisions;
}
