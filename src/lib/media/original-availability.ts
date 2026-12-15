import { z } from "zod";

/** Current C state. A historical receipt carries no availability guarantee. */
export const retirementState = z.enum([
  "retirement_pending",
  "retirement_uncertain",
  "server_original_retired",
]);
export type RetirementState = z.infer<typeof retirementState>;

export const custodyAvailability = z.union([
  z.enum(["catalog_present", "absent", "not_received", "unverified"]),
  retirementState,
]);

export type ServerOriginalAvailability = z.infer<typeof custodyAvailability>;
