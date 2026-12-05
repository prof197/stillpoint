import type { z } from "zod";
import {
  type AnyContract,
  BUILTIN_CHECKS,
  type Offer,
  type RecordedFinding,
} from "../contract/index.ts";
import { fieldOf, joinPath } from "./paths.ts";

export interface SchemaStage {
  /** Blockers only; any one of them stops validation. */
  readonly findings: readonly RecordedFinding[];
  /** Fields absent from the offer, in contract order. */
  readonly missing: readonly string[];
  /** The parsed values of the fields present, so later stages see what the schemas produce. */
  readonly values: Readonly<Record<string, unknown>>;
}

/**
 * Parses each offered field with its own schema. An absent field is not an error here: offers
 * may be partial, and only contract checks need every field.
 */
export function schemaStage(contract: AnyContract, offer: Offer): SchemaStage {
  const findings: RecordedFinding[] = [];
  const missing: string[] = [];
  const parsed: [string, unknown][] = [];
  const block = (path: string, message: string) =>
    findings.push({
      checkId: BUILTIN_CHECKS.schema.id,
      checkKind: "builtin",
      severity: BUILTIN_CHECKS.schema.severity,
      path: [path],
      message,
    });

  for (const [name, field] of Object.entries(contract.fields)) {
    // A JSON client can't send undefined, but a JavaScript caller spreading a partial object
    // can; both mean the field hasn't been offered yet.
    const value = Object.hasOwn(offer.values, name) ? offer.values[name] : undefined;
    if (value === undefined) {
      missing.push(name);
      continue;
    }
    const result = parse(field.schema, value);
    if (result.success) parsed.push([name, result.data]);
    else for (const issue of result.issues) block(joinPath(name, issue.path), issue.message);
  }

  for (const key of Object.keys(offer.values)) {
    if (!Object.hasOwn(contract.fields, key)) {
      block(key, `"${key}" is not a field of this contract`);
    }
  }
  for (const key of Object.keys(offer.citations)) {
    if (!Object.hasOwn(contract.fields, fieldOf(key))) {
      block(key, `Cites "${key}", which is not inside any field of this contract`);
    }
  }

  // fromEntries defines own properties, so a field named like an Object.prototype member
  // can't reach the prototype.
  return { findings, missing, values: Object.fromEntries(parsed) };
}

type Parsed =
  | { readonly success: true; readonly data: unknown }
  | {
      readonly success: false;
      readonly issues: readonly { path: PropertyKey[]; message: string }[];
    };

// validate is synchronous, so a schema with an async refinement throws from safeParse; that is
// the contract's mistake, reported against the field rather than thrown at the caller.
function parse(schema: z.ZodType, value: unknown): Parsed {
  try {
    const result = schema.safeParse(value);
    return result.success
      ? { success: true, data: result.data }
      : { success: false, issues: result.error.issues };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      issues: [{ path: [], message: `Its schema failed to run: ${reason}` }],
    };
  }
}
