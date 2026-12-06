# Auto-matching implementation review

This review groups the findings into three levels of production impact. Incorrect links and accounting accuracy come first, followed by missed matches and job failures, then operability and maintainability. Incorrect links can silently change a customer's accounting records. Missed links usually leave work for manual reconciliation.

## Incorrect links and accounting accuracy

### 1. The job reprocesses transactions that already have a match

`runAutoMatching` selects every transaction for the company without checking `transaction.matched_invoice_id IS NULL`. Every rerun therefore evaluates transactions that already have an invoice linked. If the matcher selects a different invoice, the update can replace the existing link and silently change which invoice the payment is recorded against.

As the company's transaction history grows, every rerun repeats the matching work for old payments, even when only a few transactions are new. Filtering for unmatched transactions keeps work on previously matched payments from accumulating across runs.

### 2. One invoice can be linked to different transactions

A single supplier invoice can appear to have been paid in full twice. The candidate query lets different transactions select an invoice that already appears in another transaction's `matched_invoice_id`. If one full payment per invoice is the product rule, exclude invoices that are already linked and enforce uniqueness in PostgreSQL so two workers cannot claim the same invoice.

### 3. Floating-point amounts break exact matching

The starter stores monetary amounts as `real` and uses JavaScript `===` to compare the invoice net amount plus VAT with the bank amount. In a check of all 35,417 seeded invoices, 7,754 (21.9%) failed that comparison even when the hypothetical bank amount represented the exact same cent total. For example, a payment of 324.91 can be rejected for an invoice with net 270.76 and VAT 54.15. An exact amount is a core eligibility rule, so this creates avoidable manual reconciliation at scale. At larger amounts, distinct cent values can also collapse to the same `real` value. Store exact amounts as `numeric(18, 2)` and compare them in PostgreSQL.

### 4. Soft-deleted records can still be reconciled

Neither the transaction query nor the invoice query checks `deleted_at`. The seed contains 736 soft-deleted invoices and 12 soft-deleted transactions. In the baseline run for company `900997767`, 12 links pointed to soft-deleted invoices and 5 were on soft-deleted bank transactions. These counts can overlap. A customer can therefore see a payment reconciled against a bill that was removed, or a removed payment treated as a settlement. Exclude soft-deleted rows in candidate selection and check that they are still active when saving the link.

### 5. Incoming transactions can be matched as supplier payments

The transaction query filters by company, and `findMatch` compares the invoice total to `Math.abs(transaction.amount)`. As a result, a positive deposit can qualify just like an outgoing payment with the same absolute amount. The seeded run linked 8 incoming transactions. An incoming transfer can then appear to pay a supplier bill. Filter for outgoing transactions before looking for candidates.

### 6. A cancelled invoice can appear paid

A bank payment can be recorded against a cancelled supplier invoice, leaving the payment associated with a bill the company no longer owes. `getCandidates` selects invoices by company without checking `invoice_status`. In the seeded run, 29 saved links pointed to cancelled invoices. Exclude invoices with `invoice_status = 'Cancelled'` when selecting candidates.

### 7. Tied candidates can produce an arbitrary match

`findMatch` sorts by score and selects the first candidate even when several share the best score. The source query has no `ORDER BY`, so the winner can depend on the order PostgreSQL returns the rows. In the seeded run, 35 transactions had tied best scores. Leave ambiguous payments unmatched and record the reason so someone can review them later.

A single eligible invoice can also be the wrong bill. Require evidence from the bank reference or a known supplier in the label, and leave the payment unmatched when the evidence is absent or points to a different invoice.

### 8. A duplicate SIREN can send the matcher to the wrong company

The schema does not enforce uniqueness on `company.siren`, and the company query keeps only the first returned row. If two rows share a SIREN, PostgreSQL can return either first and the job can write matches for the wrong company. Reject ambiguous lookups. If one company per SIREN is a product rule, enforce it in PostgreSQL after checking existing data for duplicates.

### 9. Text due dates can shift the matching window

`buying_invoice.due_date` is a `varchar` while `transaction.date` is a PostgreSQL `date`. The matcher converts both to JavaScript timestamps, then floors the difference in days. In the seeded run on a Europe/Paris runtime, that calculation treated a March 14 due date and March 18 payment date as three days apart and let the invoice into the candidate list. Migrate `due_date` to PostgreSQL `date` and compare calendar dates using the inclusive window from `transaction.date - 3` to `transaction.date + 30`. Check existing values for blanks, malformed dates, and ambiguous formats before converting them.

### 10. Interpolated SQL creates a latent injection risk

The starter embeds `companySiren` and subsequent IDs directly in SQL strings. If a future caller accepts a SIREN from a request or job payload, the input could change the query and its company scope. The current CLI passes a hard-coded SIREN and the other interpolated values come from database IDs, so exposure in this entry point is low. Bind values with `pg` parameters and verify the caller is allowed to run the job for the requested company if the entry point is exposed later.

## Missed matches and job failures

### 11. A null supplier name can cause the job to skip a transaction

The TypeScript type says `supplier_name` is a string, but PostgreSQL allows it to be `NULL`. In the seeded run, `normalizeLabel` called `.trim()` on a null supplier name. The exception stopped scoring for the whole transaction, so the matcher missed the chance to evaluate any remaining invoices. A missing supplier name should contribute no text evidence while the matcher continues checking the invoice number and any other candidates.

### 12. Company lookup failures give little diagnostic context

The company lookup runs before the transaction-level `try/catch`. If no row matches the SIREN, the job reaches `company.id` and throws a generic error. If the query itself fails, the top-level handler logs the error without adding the lookup stage or the SIREN. Handle a missing company explicitly and include the stage and SIREN on query failures while preserving the original error. Operators can then distinguish missing data from a database outage.

### 13. Record why a transaction with a missing date was skipped

The transaction date is required to check the invoice due-date window. The starter does not record a reason when a transaction has no date, so an operator cannot easily find payments that need a data correction. Save a searchable reason such as `missing_transaction_date`, retry matching once the date is filled in, and clear the reason after reevaluating the transaction.

## Operability and maintainability

### 14. The skip log does not identify which transaction failed

The catch block writes `console.log("skip", e)`. The stack trace shows where the error occurred, but the log gives the operator no transaction ID or company ID to look up. The same catch also handles database errors, and the final summary does not distinguish failures from transactions with no convincing match. Log the company ID, transaction ID, processing step and reason, and report a separate failure count so operators can locate affected transactions and decide whether to retry.

### 15. The job reloads all company invoices for every transaction

`runAutoMatching` calls `getCandidates(company.id)` inside the transaction loop. That query loads every invoice for the company each time, so the seeded run made 1,200 invoice queries for 1,200 transactions. As transaction and invoice histories grow, PostgreSQL repeatedly sends the same rows and the matcher repeatedly scans them, slowing down the job.

The amount and due-date filters also run in TypeScript over the full invoice list for each transaction. The cost of those scans grows with both the number of transactions and the invoice history. Apply company, amount, and date conditions in one SQL query so PostgreSQL returns the eligible transaction–invoice pairs. TypeScript can then assess the reference and supplier evidence.

### 16. The matching decision is hard to test in isolation

`matcher.ts` contains the database row types, SQL reads and writes, matching rules, and error handling. The matching decision lives in the private `findMatch` function, while the starter tests cover only label normalization and date arithmetic. A change to which invoice wins can therefore pass the current tests. Make the selection function directly testable with plain inputs, keep database operations in the job runner, and use an integration test to verify that the chosen link is saved.

## Product decisions, scope and next steps

I chose to require evidence beyond the amount and due date. The matcher saves a link when one eligible invoice remains and a complete invoice reference or a recognized supplier in the bank label supports it. When both clues are present, they must agree. A lone candidate with neither clue stays unmatched with `low_confidence`. I would ask product whether supplier evidence alone is sufficient, which bank reference formats identify an invoice, and which supplier aliases we can trust.

The rewrite assumes one full payment per invoice and a single currency with two decimal places. I deferred split payments, currency conversion, and repair of historical links. Pending bank transactions remain eligible under the same rules as other outgoing payments. I would confirm which statuses qualify, whether automatic matching should wait until the payment is booked, and how to handle a link if a pending payment is cancelled.

Before rollout, I would build a dry-run mode and compare its proposed links with manually confirmed payments. I would measure wrong links and missed matches, with priority on reducing wrong links even if more payments remain unmatched. I would also audit every existing automatic link against the new rules and send failures for manual review. The matcher skips already-linked payments, and `20260102000000_matching_types.sql` stops if duplicate invoice links still exist.

I would measure candidate volume and transaction time before introducing batches. If an early batch saves a link, a competing payment in a later batch can receive `no_eligible_invoice`, hiding the conflict. I would stage proposed links across all batches before saving so both payments can be sent to review.

If the product needs matches soon after new bank transactions or invoices arrive, and those feeds already publish to Kafka, I would trigger matching requests keyed by company ID. A worker could combine several requests for one company into a single run. PostgreSQL would still guard the write and enforce invoice uniqueness so a redelivered request can be processed safely.
