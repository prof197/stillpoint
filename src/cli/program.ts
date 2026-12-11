import { Command } from "commander";
import { registerAct } from "./commands/act.ts";
import { registerApprove } from "./commands/approve.ts";
import { registerApproveRest } from "./commands/approve-rest.ts";
import { registerCheck } from "./commands/check.ts";
import { registerCorrect } from "./commands/correct.ts";
import { registerEvals } from "./commands/evals.ts";
import { registerPromote } from "./commands/promote.ts";
import { registerReject } from "./commands/reject.ts";
import { registerReplay } from "./commands/replay.ts";
import { registerReview } from "./commands/review.ts";
import { registerServe } from "./commands/serve.ts";
import { registerStats } from "./commands/stats.ts";
import type { Handlers } from "./handlers.ts";

/** The `stillpoint` command, with each subcommand handing its parsed arguments to a handler. */
export function buildProgram(handlers: Handlers): Command {
  const program = new Command("stillpoint").description(
    "Review contract runs, serve contract tools, hold versions to code, and report what runs show.",
  );
  registerReview(program, handlers);
  registerApprove(program, handlers);
  registerApproveRest(program, handlers);
  registerCorrect(program, handlers);
  registerReject(program, handlers);
  registerServe(program, handlers);
  registerCheck(program, handlers);
  registerStats(program, handlers);
  registerEvals(program, handlers);
  registerPromote(program, handlers);
  registerAct(program, handlers);
  registerReplay(program, handlers);
  return program;
}
