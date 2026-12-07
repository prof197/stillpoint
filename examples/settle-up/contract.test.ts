import { dependenciesOf } from "stillpoint";
import { describe, expect, it } from "vitest";
import { contract } from "./contract.ts";
import { netBalances, unsettled } from "./net.ts";

describe("netBalances", () => {
  it("adds each person's balances across the trips, keeping anyone who nets to zero", () => {
    expect(
      netBalances([
        { balances: { alpha: 5000, bravo: -5000 } },
        { balances: { alpha: -3684, bravo: 6667, charlie: -2983, delta: 0 } },
      ]),
    ).toEqual({ alpha: 1316, bravo: 1667, charlie: -2983, delta: 0 });
  });

  it("nets one trip to itself", () => {
    const balances = { alpha: 31500, bravo: -12000, charlie: -19500 };
    expect(netBalances([{ balances }])).toEqual(balances);
  });
});

describe("unsettled", () => {
  it("is empty once the transfers pay everyone", () => {
    expect(
      unsettled({ alpha: 6000, bravo: -10000, charlie: 4000 }, [
        { from: "bravo", to: "alpha", cents: 6000 },
        { from: "bravo", to: "charlie", cents: 4000 },
      ]),
    ).toEqual([]);
  });

  it("counts someone who appears only in a transfer as starting at zero", () => {
    expect(unsettled({}, [{ from: "alpha", to: "bravo", cents: 100 }])).toEqual([
      { person: "alpha", cents: 100 },
      { person: "bravo", cents: -100 },
    ]);
  });
});

describe("the contract", () => {
  it("reads only the trips' balances, from many runs, without waiting for them to settle", () => {
    expect(dependenciesOf(contract)).toEqual([
      {
        key: "trips",
        contract: "expense_split",
        fields: ["balances"],
        many: true,
        requirePriorSettlement: false,
      },
    ]);
  });
});
