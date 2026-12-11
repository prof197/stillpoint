# Group expense split, version 1

Frozen. These are version 1's contract, lookups and synthetic trips, byte for byte as they ran,
so replay and the gate comparison judge each version 1 run by the code that judged it.
`stillpoint check` holds this contract to the fingerprint version 1 had when version 2 replaced
it, so the files can't change.

Version 1 held the transfers to the accepted set when a case was replayed, though many sets of
transfers settle the same balances. Version 2, one folder up, declares them free: replay and
qualification hold them to the checks instead. Nothing else changed, so an agent is shown the
same contract under both.
