import { V1_READ_ONLY_MESSAGE, V1_MEDIA_PAUSED_MESSAGE } from "@/lib/field/v1-read-only";
import { V1ArchiveHistory } from "@/components/field/v1-archive-history";
import { notFound } from "next/navigation";
import Link from "next/link";
import { cookies } from "next/headers";
import { z } from "zod";
import { verifySession } from "@/lib/auth/dal";
import { QueuePanel } from "@/components/queue/queue-panel";
import { getSessionEntryPlaceCatalog } from "@/lib/field/session-place";
import { selectablePlaceOptions } from "@/lib/field/safe-place-options";
import { ObservationForm } from "@/components/field/observation-form";
import { AppendObservationMedia } from "@/components/field/append-observation-media";
import {
  imageDerivativeAssetIds,
  mediaWithoutSignedUrls,
  resolveMediaForDisplay,
  selectMediaForDisplay,
} from "@/lib/media/photo-display";
import { PHOTO_DISPLAY_COOKIE, photoDisplayMode } from "@/lib/media/photo-display-preference";
import { IMAGE_DERIVATIVE_PROFILE_VERSION } from "@/lib/media/derivatives";
import { CorrectObservationPlaceForm } from "@/components/place/correct-place-forms";
import { CorrectObservationTimeForm } from "@/components/place/correct-time-form";
import { ObservationContentStatus } from "@/components/field/observation-content-status";
import { ObservationDeletePanel } from "@/components/field/observation-delete-panel";
import { EvidencePanel } from "@/components/media/evidence-panel";
import { ChangeHistory } from "@/components/place/change-history";
import { loadPlaceNames } from "@/lib/field/place-names";
import {
  OBSERVED_AT_SOURCE_LABELS,
  PRESENCE_LABELS,
  IDENTIFICATION_STATUS_LABELS,
  COUNT_BASIS_LABELS,
  LOCATION_VISIBILITY_LABELS,
} from "@/lib/field/schemas";
import { formatInstant } from "@/lib/time/zoned";
import { Card, Page, PageHeader } from "@/components/ui";
import { getObservationRoute } from "@/lib/field/session-route-access";
import { ViewerObservationDetail } from "@/components/field/viewer-detail";
import { NativeObservationMedia } from "@/components/field/native-observation-media";
import { nativeMediaFeatures, nativeThumbnailAllowed } from "@/lib/media/native-v2/features";
import { PhotoDisplayToggle } from "@/components/media/photo-display-toggle";
import { photoDeleteEnabled } from "@/lib/test-delete/photo-server";
import { observationDeleteEnabled, testDeleteUiEnabled } from "@/lib/test-delete/features";
import { readDisposalAuthority } from "@/lib/test-delete/disposal-authority";

export default async function EditObservationPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ photo?: string; survey_corrected?: string }>;
}) {
  const { id } = await params;
  const { photo, survey_corrected } = await searchParams;
  if (!z.uuid().safeParse(id).success) notFound();

  const { supabase, user } = await verifySession();
  const route = await getObservationRoute(supabase, id);
  if (!route) notFound();
  if (route.kind === "viewer") return <ViewerObservationDetail payload={route.payload} />;
  const { observation, survey } = route;
  const isV2 = survey.authz_version === 2;
  const nativeFeatures = nativeMediaFeatures();
  const archived = !isV2 && observation.archived_at !== null;
  const parentArchived = !isV2 && survey.archived_at !== null;
  const readOnly = !isV2 || archived || parentArchived;
  const { data: surveyEvents } = await supabase
    .from("observation_survey_change_events")
    .select("*")
    .eq("observation_id", observation.id)
    .order("changed_at", { ascending: false });
  const entry = await getSessionEntryPlaceCatalog(supabase, survey.id);
  const { data: allAssets } = isV2
    ? { data: [] }
    : await supabase
        .from("media_assets")
        .select("*")
        .eq("observation_id", observation.id)
        .order("display_order")
        .order("created_at")
        .order("id");
  // Include archived identities in refresh reconciliation, but not in display/order allocation.
  const assets = (allAssets ?? []).filter((m) => m.archived_at === null);
  const displayMode = photoDisplayMode((await cookies()).get(PHOTO_DISPLAY_COOKIE)?.value);
  const assetsToResolve = selectMediaForDisplay(assets, displayMode, {
    assetId: photo,
  });
  const originalAssetIds = imageDerivativeAssetIds(assetsToResolve);
  const { data: derivatives } =
    originalAssetIds.length > 0
      ? await supabase
          .from("media_derivatives")
          .select("*")
          .in("media_asset_id", originalAssetIds)
          .eq("kind", "preview")
          .eq("profile_version", IMAGE_DERIVATIVE_PROFILE_VERSION)
      : { data: [] };
  const resolved =
    assetsToResolve.length > 0
      ? await resolveMediaForDisplay(supabase, assetsToResolve, {
          derivatives: derivatives ?? [],
          preferredDerivative: "preview",
        })
      : [];
  const resolvedById = new Map(resolved.map((media) => [media.id, media]));
  const media = mediaWithoutSignedUrls(assets).map((asset) => resolvedById.get(asset.id) ?? asset);
  const originals = media.filter((m) => m.media_role === "original");
  const evidence = media.filter((m) => m.media_role === "supporting_evidence");
  const [{ data: extractions }, { data: placeEvents }, { data: timeEvents }] = await Promise.all([
    originals.length > 0
      ? supabase
          .from("media_metadata_extractions")
          .select("*")
          .in(
            "media_asset_id",
            originals.map((m) => m.id),
          )
          .order("extracted_at", { ascending: false })
      : Promise.resolve({ data: [] }),
    supabase
      .from("place_change_events")
      .select("*")
      .eq("observation_id", observation.id)
      .order("changed_at", { ascending: false }),
    supabase
      .from("observation_time_change_events")
      .select("*")
      .eq("observation_id", observation.id)
      .order("changed_at", { ascending: false }),
  ]);
  const names = await loadPlaceNames(supabase, {
    siteIds: [
      ...new Set(
        (placeEvents ?? [])
          .flatMap((e) => [e.old_site_id, e.new_site_id])
          .filter((x): x is string => !!x),
      ),
    ],
    locationIds: [
      ...new Set(
        (placeEvents ?? [])
          .flatMap((e) => [e.old_location_id, e.new_location_id])
          .filter((x): x is string => !!x),
      ),
    ],
    userIds: [...new Set([...(placeEvents ?? []), ...(timeEvents ?? [])].map((e) => e.changed_by))],
  });
  const options = entry ? selectablePlaceOptions(entry.locations) : [];
  const canEdit = entry !== null && !readOnly;
  const isOwner = user.is_anonymous === false && observation.observer_id === user.id;
  const isOwnerEdit = canEdit && isOwner;
  const showObservationDelete =
    isV2 &&
    user.is_anonymous === false &&
    observation.observer_id === user.id &&
    observationDeleteEnabled();

  return (
    <Page>
      <PageHeader
        title={archived ? "アーカイブ済みの観察" : canEdit ? "観察を編集" : "観察"}
        back={{ href: `/surveys/${survey.id}`, label: "調査に戻る" }}
      />
      {isV2 && isOwner && testDeleteUiEnabled() ? (
        <Link href="/my/test-records" prefetch={false} className="text-accent underline">
          自分の観察検索に戻る
        </Link>
      ) : null}
      {!isV2 ? (
        <p role="status">
          {V1_READ_ONLY_MESSAGE} {V1_MEDIA_PAUSED_MESSAGE}
        </p>
      ) : null}
      {readOnly ? <p role="status">{V1_READ_ONLY_MESSAGE}</p> : null}
      {readOnly || (showObservationDelete && !canEdit) ? (
        <>
          <Card title="保存されている観察内容">
            <p>
              {observation.current_vernacular_name ||
                observation.current_scientific_name ||
                "（名前未記入）"}
            </p>
            {observation.current_scientific_name ? (
              <p>{observation.current_scientific_name}</p>
            ) : null}
            {observation.taxonomic_group ? <p>分類群: {observation.taxonomic_group}</p> : null}
            <p>
              {PRESENCE_LABELS[observation.presence]} ・{" "}
              {IDENTIFICATION_STATUS_LABELS[observation.identification_status]}
            </p>
            <p>
              個体数: {observation.count_value ?? "数えていない"} ・{" "}
              {COUNT_BASIS_LABELS[observation.count_basis]}
              {observation.abundance_text ? ` ・ ${observation.abundance_text}` : ""}
            </p>
            <p>
              地点:{" "}
              {observation.location_id
                ? (entry?.locations.find((location) => location.id === observation.location_id)
                    ?.name ?? "地点")
                : "地点なし"}
            </p>
            <p>場所の公開範囲: {LOCATION_VISIBILITY_LABELS[observation.location_visibility]}</p>
            {observation.notes ? <p className="whitespace-pre-wrap">{observation.notes}</p> : null}
          </Card>
          {readOnly ? (
            <QueuePanel
              surveyId={survey.id}
              observationId={observation.id}
              serverMediaIds={(allAssets ?? []).map((asset) => asset.id)}
              readOnly
            />
          ) : null}
        </>
      ) : null}
      {isV2 && survey_corrected === "1" ? (
        <p role="status" className="rounded border border-accent p-3">
          所属調査を訂正し、履歴に記録しました。
        </p>
      ) : null}
      <Card title="現在の所属調査">
        <p>
          <Link href={`/surveys/${survey.id}`} className="text-accent">
            {formatInstant(survey.started_at, survey.time_zone)} ・ {survey.id.slice(0, 8)}
          </Link>
        </p>
        <p className="text-xs opacity-70">
          所属調査の訂正は、下の地点・日時の訂正とは別の操作です。
        </p>
      </Card>
      <Card title="現在採用している観察日時">
        <p className="text-base" data-testid="current-observed-at">
          {formatInstant(observation.observed_at, survey.time_zone, true, true)}
        </p>
        <p className="text-xs opacity-70">
          根拠: {OBSERVED_AT_SOURCE_LABELS[observation.observed_at_source]}
        </p>
      </Card>
      {isV2 ? (
        <Card
          title={process.env.V2_PREVIEW_ONLY_ENABLED === "true" ? "写真・動画" : "写真・動画の原本"}
        >
          <PhotoDisplayToggle mode={displayMode} />
          {(nativeFeatures.upload && canEdit) ||
          nativeFeatures.delivery ||
          (process.env.V2_PREVIEW_ONLY_ENABLED === "true" && isOwnerEdit) ? (
            <NativeObservationMedia
              observationId={observation.id}
              timeZone={survey.time_zone}
              uploadEnabled={
                (nativeFeatures.upload && canEdit) ||
                (process.env.V2_PREVIEW_ONLY_ENABLED === "true" && isOwnerEdit)
              }
              deliveryEnabled={nativeFeatures.delivery}
              generateThumbnail={user.is_anonymous === false && nativeThumbnailAllowed(user.id)}
              showThumbnails={displayMode !== "off"}
              photoDeleteEnabled={photoDeleteEnabled()}
              previewDisposalSurvey={
                showObservationDelete &&
                readDisposalAuthority(process.env.TEST_DELETE_DISPOSAL_AUTHORITY)?.types.includes(
                  "owner_preview_only",
                )
                  ? survey.id
                  : undefined
              }
              retiredAttachmentDeleteEnabled={
                observationDeleteEnabled() &&
                readDisposalAuthority(process.env.TEST_DELETE_DISPOSAL_AUTHORITY)?.types.includes(
                  "retired_preview",
                )
              }
              ownerMedia={isOwner ? { account: user.id, survey: survey.id } : undefined}
            />
          ) : (
            <p>現在、写真・動画の登録と原本の閲覧は利用できません。</p>
          )}
        </Card>
      ) : null}
      <ObservationContentStatus
        observation={observation}
        mediaStatuses={assets.map((asset) => asset.upload_status)}
      />
      {canEdit ? (
        <Card title="日時を訂正（理由必須・履歴に記録）">
          <CorrectObservationTimeForm
            observationId={observation.id}
            timeZone={survey.time_zone}
            currentObservedAt={observation.observed_at}
          />
        </Card>
      ) : null}
      {!isV2 ? (
        <Card title={`添付メディア（原本 ${originals.length}）`}>
          <p>{V1_MEDIA_PAUSED_MESSAGE}</p>
          {!readOnly ? (
            <AppendObservationMedia
              observationId={observation.id}
              surveyId={survey.id}
              timeZone={survey.time_zone}
              maxDisplayOrder={Math.max(-1, ...(assets ?? []).map((m) => m.display_order))}
              serverMediaIds={(allAssets ?? []).map((m) => m.id)}
            />
          ) : null}
        </Card>
      ) : null}
      {!isV2 && (originals.length > 0 || evidence.length > 0) ? (
        <Card title="証拠（抽出メタデータ・補助証拠）">
          <EvidencePanel
            originals={originals}
            evidence={evidence}
            extractions={extractions ?? []}
            timeZone={survey.time_zone}
            photoDisplayMode={displayMode}
          />
        </Card>
      ) : null}
      <Card title="訂正履歴（場所・日時）">
        <ChangeHistory
          placeEvents={placeEvents ?? []}
          timeEvents={timeEvents ?? []}
          timeZone={survey.time_zone}
          names={names}
        />
      </Card>
      {canEdit && entry ? (
        <>
          <Card title="地点を訂正（理由必須・履歴に記録）">
            <CorrectObservationPlaceForm
              observationId={observation.id}
              siteId={entry.field_id}
              locations={options}
              currentLocationId={observation.location_id}
            />
          </Card>
          <Card title="観察内容を編集">
            <ObservationForm
              surveyId={survey.id}
              timeZone={survey.time_zone}
              defaultLocationId={entry.survey_location_id}
              options={options}
              existing={observation}
              hasExistingAttachment={assets.length > 0}
            />
          </Card>
        </>
      ) : null}
      {showObservationDelete ? (
        <ObservationDeletePanel
          observationId={observation.id}
          surveyId={survey.id}
          timeZone={survey.time_zone}
        />
      ) : null}
      {!isV2 ? (
        <V1ArchiveHistory
          client={supabase}
          id={observation.id}
          kind="observation"
          timeZone={survey.time_zone}
        />
      ) : null}
      <Card title="所属調査の訂正履歴">
        {surveyEvents && surveyEvents.length > 0 ? (
          <ol className="space-y-3 text-sm">
            {surveyEvents.map((event) => (
              <li key={event.id}>
                <p>
                  {formatInstant(event.changed_at, survey.time_zone, true, true)} ・
                  {event.old_survey_id.slice(0, 8)} → {event.new_survey_id.slice(0, 8)}
                </p>
                <p>
                  操作者: {event.changed_by === observation.owner_id ? "自分" : event.changed_by}
                </p>
                <p>理由: {event.reason}</p>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-sm opacity-70">訂正履歴はありません。</p>
        )}
      </Card>
    </Page>
  );
}
