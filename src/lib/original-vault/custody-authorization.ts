"use client";

import { z } from "zod";
import type { NativeMediaContext } from "@/lib/media/native-v2/browser";
import { confirmObservationMedia } from "@/lib/media/owner-observation-media";
import { previewProfile } from "@/lib/media/owner-preview/contract";
import type { LocalCustodyOriginal } from "./custody-manifest";

/** A successful scoped read could not prove this specific association. */
export class LocalCustodyTargetUnavailable extends Error {}

const previews = z.array(z.strictObject({ mediaId: z.uuid(), profile: previewProfile }));

/** Check the current canonical Observation before authorizing the local association.
 * Historical receipts prove what was received, never current server bytes. */
export async function confirmLocalCustody(
  context: NativeMediaContext,
  account: string,
  original: LocalCustodyOriginal,
) {
  const headers = await context.headers();
  await context.bearerHeaders(account);
  for (const relation of original.associations) {
    const { data, error } = await context.client
      .from("observations")
      .select("id, survey_id, client_sync_id, creator_participant_id, surveys!inner(authz_version)")
      .eq("id", relation.observation)
      .eq("survey_id", relation.survey)
      .eq("client_sync_id", relation.observationClientId)
      .eq("creator_participant_id", context.token.namespace.participant_id)
      .eq("surveys.authz_version", 2)
      .is("archived_at", null)
      .abortSignal(AbortSignal.any([context.signal, AbortSignal.timeout(12_000)]))
      .maybeSingle();
    context.assertCurrent();
    if (error) throw new Error("local_custody_observation_check_failed");
    if (
      !data ||
      data.id !== relation.observation ||
      data.survey_id !== relation.survey ||
      data.client_sync_id !== relation.observationClientId ||
      data.creator_participant_id !== context.token.namespace.participant_id
    )
      throw new LocalCustodyTargetUnavailable("local_custody_observation_unavailable");
    if (relation.receipt.kind === "preview") {
      const response = await fetch("/api/media/owner-preview?observation=" + relation.observation, {
        headers,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([context.signal, AbortSignal.timeout(12_000)]),
      });
      if (!response.ok) throw new Error("local_custody_preview_unavailable");
      const profile = relation.receipt.value.profile;
      const entries = previews.parse(await response.json());
      if (
        entries.filter((item) => item.mediaId === relation.media && item.profile === profile)
          .length !== 1
      )
        throw new LocalCustodyTargetUnavailable("local_custody_media_unavailable");
    } else {
      const { row } = await confirmObservationMedia(
        context,
        account,
        relation.survey,
        relation.observation,
        false,
      );
      if (!row) throw new Error("local_custody_media_check_failed");
      const index = row.entries.findIndex(
        (entry) =>
          entry.media_asset_id === relation.media &&
          entry.media_type === (original.mime.startsWith("video/") ? "video" : "image"),
      );
      if (index < 0 || row.derivatives[index]?.migrated)
        throw new LocalCustodyTargetUnavailable("local_custody_media_unavailable");
    }
    context.assertCurrent();
  }
}
