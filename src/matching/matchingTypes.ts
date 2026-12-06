export type InvoiceCandidateRow = {
  transaction_id: string;
  label: string | null;
  reference: string | null;
  missing_date: boolean;
  invoice_id: string | null;
  invoice_number: string | null;
  supplier_name: string | null;
};

export type MatchDecision = {
  invoice_id: string | null;
  reason:
    | 'missing_transaction_date'
    | 'no_eligible_invoice'
    | 'ambiguous_match'
    | 'invoice_claim_conflict'
    | 'contradicting_reference'
    | 'contradicting_supplier'
    | 'low_confidence'
    | null;
};

export type MatchUpdate = MatchDecision & { transaction_id: string };
