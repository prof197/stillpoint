# Invoice from a purchase order, version 1

Frozen. These are version 1's contract, lookups and synthetic jobs, byte for byte as they ran,
so replay and the gate comparison judge each version 1 run by the code that judged it.
`stillpoint check` holds this contract to the fingerprint version 1 had when version 2 replaced
it, so the files can't change.

Version 1 had no way to know which estimate lines were ready to bill, and earlier invoices gave
only their subtotals. Version 2, one folder up, adds the deliveries and each earlier invoice's
lines.
