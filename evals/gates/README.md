# The gate comparison's bar

The gate comparison re-judges each committed agent-eval run's first complete offer under three
gates, each one the stages before it plus one more:

| Gate              | Objects on                                                                   |
| ----------------- | ---------------------------------------------------------------------------- |
| Schema only       | Schema findings and missing scored fields: what structured output guarantees |
| Schema, citations | The above, plus the built-in checks                                          |
| stillpoint        | The above, plus the contract's own checks                                    |

A gate objects to an offer when a blocker or flag it runs fires at a scored field, as the
agent-eval cells count objections. The bar below was set before the first full live run and is
committed ahead of it, so this file's history shows it came first. `bar.json` holds the same
numbers for the report to read.

## The bar

The population is every first offer that the schema-only gate accepts and whose scored values are
wrong, across all providers and tiers: the schema misses.

1. **It applies only with at least 20 such offers.** With fewer, the result is "too few errors to
   judge; the inputs were too easy", and nothing more is claimed.
2. **The gates beyond the schema stop at least half of them:** full stillpoint objects to at
   least half of the wrong first offers the schema accepted.
3. **They add false alarms on no more than 1 in 10 right first offers:** of the first offers the
   schema accepts whose scored values are right, full stillpoint objects to at most one in ten.

Clearing the bar supports one claim: on these contracts, the checks beyond structured output at
least halve schema misses. A miss is reported as plainly, and the per-gate breakdown shows
where checking effort goes next: citations, contract rules or judgment.

## Caveats, stated either way

- The offers came from agents asked to cite their sources and shown the full tools, so an agent
  asked only for schema-valid output might behave differently. The comparison measures what each
  gate catches in the same offers, not what each setup would have produced.
- The inputs and the checks were both written for these examples.
