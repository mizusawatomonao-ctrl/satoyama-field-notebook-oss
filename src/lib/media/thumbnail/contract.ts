import { z } from "zod";
import { NATIVE_MAX_BYTES } from "../native-v2/contract";
import { IMAGE_MIME_TYPES, VIDEO_MIME_TYPES } from "../validate";

export const THUMBNAIL_MAX_BYTES = 2 * 1024 * 1024;

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const thumbnailSource = z.strictObject({
  originalPath: z.string().regex(new RegExp(`^${uuid}/native-v2/${uuid}$`)),
  originalSize: z.number().int().min(1).max(NATIVE_MAX_BYTES),
  originalMime: z.enum([...IMAGE_MIME_TYPES, ...VIDEO_MIME_TYPES]),
  originalSha: digest,
  thumbnailPath: z
    .string()
    .regex(
      new RegExp(`^${uuid}/observations/${uuid}/derived/${uuid}/v1/(?:thumbnail|poster)\\.webp$`),
    ),
  ready: z.boolean(),
});

export type ThumbnailSource = z.infer<typeof thumbnailSource>;

export type ThumbnailEvidence = {
  width: number;
  height: number;
  size: number;
  sha256: string;
};
