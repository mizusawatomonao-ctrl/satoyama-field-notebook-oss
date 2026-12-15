import { z } from "zod";
import { ALLOWED_MIME_TYPES } from "../validate";

export const NATIVE_MAX_BYTES = 45 * 1024 * 1024;
const uuid = z.uuid();
export const intentSchema = z.strictObject({
  observationId: uuid,
  operationId: uuid,
  size: z.number().int().min(1).max(NATIVE_MAX_BYTES),
  mime: z.string().refine((v) => ALLOWED_MIME_TYPES.includes(v)),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export const referenceSchema = z.strictObject({ reservationId: uuid, operationId: uuid });
export const requestSchema = z.discriminatedUnion("action", [
  intentSchema.extend({ action: z.literal("reserve") }),
  referenceSchema.extend({ action: z.literal("reconcile") }),
  referenceSchema.extend({ action: z.literal("finalize") }),
  referenceSchema.extend({ action: z.literal("resume"), requestId: uuid }),
]);
export type Intent = z.infer<typeof intentSchema>;
export type Reference = z.infer<typeof referenceSchema>;
export interface Reservation {
  id: string;
  operation_id: string;
  observation_id: string;
  storage_bucket: "v2-media";
  storage_path: string;
  expected_size_bytes: number;
  expected_mime_type: string;
  expected_sha256: string;
  expires_at: string;
  state: string;
}
export interface Receipt {
  id: string;
  reservation_id: string;
  operation_id: string;
  media_asset_id: string;
  verified_size_bytes: number;
  verified_mime_type: string;
  verified_sha256: string;
  finalized_at: string;
}
export const resumePermitSchema = z.strictObject({
  id: uuid,
  request_id: uuid,
  reservation_id: uuid,
  issued_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }),
});
export type ResumePermit = z.infer<typeof resumePermitSchema>;
export const resumeRequestSchema = z.strictObject({
  request_id: uuid,
  permit: resumePermitSchema.optional(),
});
export type ResumeRequest = z.infer<typeof resumeRequestSchema>;
export type UploadResult =
  | { status: "deleted" }
  | { status: "reserved"; reservation: Reservation }
  | { status: "missing"; reservation: Reservation }
  | { status: "matched"; reservation: Reservation }
  | { status: "finalized"; receipt: Receipt }
  | { status: "expired" }
  | { status: "resumable" | "resume_expired"; reservation: Reservation; permit: ResumePermit }
  | { status: "uncertain" };

export const reservationSchema = z.strictObject({
  id: uuid,
  operation_id: uuid,
  observation_id: uuid,
  storage_bucket: z.literal("v2-media"),
  storage_path: z.string().min(1),
  expected_size_bytes: intentSchema.shape.size,
  expected_mime_type: intentSchema.shape.mime,
  expected_sha256: intentSchema.shape.sha256,
  expires_at: z.iso.datetime({ offset: true }),
  state: z.string(),
});
// U2 serializes its immutable ledger receipt, including internal protected IDs.
// Project only public receipt fields; never render/store raw row extensions.
export const receiptSchema = z.object({
  id: uuid,
  reservation_id: uuid,
  operation_id: uuid,
  media_asset_id: uuid,
  verified_size_bytes: intentSchema.shape.size,
  verified_mime_type: intentSchema.shape.mime,
  verified_sha256: intentSchema.shape.sha256,
  finalized_at: z.iso.datetime({ offset: true }),
});
export const uploadResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("deleted") }),
  z.strictObject({ status: z.literal("reserved"), reservation: reservationSchema }),
  z.strictObject({ status: z.literal("missing"), reservation: reservationSchema }),
  z.strictObject({ status: z.literal("matched"), reservation: reservationSchema }),
  z.strictObject({ status: z.literal("finalized"), receipt: receiptSchema }),
  z.strictObject({ status: z.literal("expired") }),
  z.strictObject({
    status: z.literal("resumable"),
    reservation: reservationSchema,
    permit: resumePermitSchema,
  }),
  z.strictObject({
    status: z.literal("resume_expired"),
    reservation: reservationSchema,
    permit: resumePermitSchema,
  }),
  z.strictObject({ status: z.literal("uncertain") }),
]);
