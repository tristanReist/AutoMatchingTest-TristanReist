import { describe, expect, it } from 'vitest';
import type { InvoiceCandidateRow } from './matchingTypes';
import { decideMatches } from './selection';

describe('invoice selection', () => {
  const pair = (invoiceId: string, number: string | null, label: string | null): InvoiceCandidateRow => ({
    transaction_id: 'payment', invoice_id: invoiceId, invoice_number: number,
    label, reference: null, supplier_name: null, missing_date: false,
  });

  it('uses a complete reference to distinguish multiple candidates', () => {
    const label = 'VIREMENT F-2026-142.';
    expect(decideMatches([pair('first', 'F-2026-14', label), pair('second', 'F-2026-142', label)], []))
      .toEqual([{ transaction_id: 'payment', invoice_id: 'second', reason: null }]);
  });

  it('leaves multiple candidates with no evidence unmatched', () => {
    expect(decideMatches([pair('first', 'F-2026-142', null), pair('second', 'F-2026-143', null)], []))
      .toEqual([{ transaction_id: 'payment', invoice_id: null, reason: 'ambiguous_match' }]);
  });

  it('accepts a structured reference when the bank label has none', () => {
    const row = { ...pair('first', 'F-2026-142', 'SEPA'), reference: ' F-2026-142 ' };
    expect(decideMatches([row], [])).toEqual([{ transaction_id: 'payment', invoice_id: 'first', reason: null }]);
  });

  it('rejects a label reference that conflicts with the structured reference', () => {
    const row = { ...pair('first', 'F-2026-142', 'SEPA F-2026-143'), reference: 'F-2026-142' };
    expect(decideMatches([row], [])).toEqual([{ transaction_id: 'payment', invoice_id: null, reason: 'contradicting_reference' }]);
  });

  it('uses a supplier name as a full phrase and does not match inside a different word', () => {
    const elis = { ...pair('first', null, 'PRLV SEPA ELIS SERVICES'), supplier_name: 'Élis' };
    const unrelated = { ...elis, label: 'CB DELIS MARKET' };
    expect(decideMatches([elis], ['Élis'])).toEqual([{ transaction_id: 'payment', invoice_id: 'first', reason: null }]);
    expect(decideMatches([unrelated], ['Élis'])).toEqual([{ transaction_id: 'payment', invoice_id: null, reason: 'low_confidence' }]);
  });
});
