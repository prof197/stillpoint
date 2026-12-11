import { defineFulfiller, run } from "stillpoint";
import { contract, Invoice } from "./contract.ts";
import { llm } from "./llm.ts";

export const fulfiller = defineFulfiller(contract, {
  name: "invoice_drafter",
  version: 1,
  source: import.meta.url,
  config: { model: "your-model" },
  // Your reads and model call, unchanged, each value citing the read it came from.
  async fulfill(id, { read }) {
    const proposal = await read.proposal(id);
    const client = await read.client(proposal.clientId);
    const invoice = await llm.parse(Invoice, { proposal, client });
    return {
      values: invoice,
      cite: { taxCents: client, totalCents: proposal },
    };
  },
});

// Run as a script, it drafts one invoice into ./stillpoint.db; `stillpoint check` imports the
// module without running it.
if (import.meta.main) {
  const outcome = await run(contract, "prop-123", fulfiller);
  console.log(outcome.runId, outcome.submit.result);
}
