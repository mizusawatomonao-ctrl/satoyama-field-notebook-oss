import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { cookies } from "next/headers";
import { z } from "zod";
import { surveyTimeReviewSchema } from "./survey-time-contract";

const COOKIE = "survey-time-review-key";
const sealedSchema = z
  .object({
    ...surveyTimeReviewSchema.shape,
    token: z.undefined().optional(),
    context: z.string().regex(/^[0-9a-f]{64}$/),
    receipt: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .refine((review) => review.confirmationRequired === review.outsideCount > 0);
export type SealedSurveyTimeReview = z.infer<typeof sealedSchema>;

async function reviewKey(create: boolean) {
  const store = await cookies();
  const existing = store.get(COOKIE)?.value;
  if (existing && /^[0-9a-f]{64}$/.test(existing)) return Buffer.from(existing, "hex");
  if (!create) return null;
  const key = randomBytes(32);
  // Session cookie, no receipt TTL. Shared by server instances, never sent in UI props.
  store.set(COOKIE, key.toString("hex"), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: "/",
  });
  return key;
}
export async function sealSurveyTimeReview(review: SealedSurveyTimeReview) {
  const key = await reviewKey(true);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key!, iv);
  const body = Buffer.concat([cipher.update(JSON.stringify(review), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}
export async function openSurveyTimeReview(token: string) {
  try {
    if (typeof token !== "string" || token.length > 24000) return null;
    const key = await reviewKey(false);
    if (!key) return null;
    const bytes = Buffer.from(token, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const body = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
    const parsed = sealedSchema.safeParse(JSON.parse(body.toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
