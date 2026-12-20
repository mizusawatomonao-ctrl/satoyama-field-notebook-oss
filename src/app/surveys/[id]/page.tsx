import { V1_READ_ONLY_MESSAGE, V1_MEDIA_PAUSED_MESSAGE } from "@/lib/field/v1-read-only";
import { V1ArchiveHistory } from "@/components/field/v1-archive-history";
import { getSurveyPlaceCatalog } from "@/lib/field/site-access";
import {
  canManageSurveyPlaceCorrection,
  getSessionEntryPlaceCatalog,
  getSessionPlaceSummary,
} from "@/lib/field/session-place";
import { selectablePlaceOptions } from "@/lib/field/safe-place-options";
import Link from "next/link";
import { surveyLifecycle } from "@/lib/field/archive-recovery";
import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { z } from "zod";
import { canUseLocalOriginalCustody } from "@/lib/original-vault/custody-features";
import { verifySession } from "@/lib/auth/dal";
import { buildLocationTree, flattenLocationTree, locationLabel } from "@/lib/field/locations";
import {
  COUNT_BASIS_LABELS,
  IDENTIFICATION_STATUS_LABELS,
  PRESENCE_LABELS,
} from "@/lib/field/schemas";
import { formatInstant } from "@/lib/time/zoned";
import { QueuePanel } from "@/components/queue/queue-panel";
import {
  imageDerivativeAssetIds,
  mediaWithoutSignedUrls,
  resolveMediaForDisplay,
  selectMediaForDisplay,
} from "@/lib/media/photo-display";
import { PHOTO_DISPLAY_COOKIE, photoDisplayMode } from "@/lib/media/photo-display-preference";
import { IMAGE_DERIVATIVE_PROFILE_VERSION } from "@/lib/media/derivatives";
import { ObservationForm } from "@/components/field/observation-form";
import { OwnerPreviews } from "@/components/field/owner-previews";
import { ObservationContentStatus } from "@/components/field/observation-content-status";
import { Card, EmptyState, Page, PageHeader } from "@/components/ui";
import type { ObservationRow } from "@/lib/supabase/database.types";
import { getSessionRoute } from "@/lib/field/session-route-access";
import {
  eligibleSurveyTimeOwner,
  hasSurveyTimeEvent,
  surveyTimeActor,
} from "@/lib/field/survey-time";
import { SURVEY_TIME_SUCCESS } from "@/lib/field/survey-time-contract";
import { ViewerSessionDetail } from "@/components/field/viewer-detail";
import {
  nativeMediaFeatures,
  nativeThumbnailAllowed,
  ownerObservationListResumeEnabled,
} from "@/lib/media/native-v2/features";
import { vaultFirstCaptureEnabled } from "@/lib/local-drafts/v2-features";
import { NativeMediaSummary } from "@/components/field/native-media-summary";
import { testDeleteUiEnabled } from "@/lib/test-delete/features";
import { OwnerObservationList } from "@/components/field/owner-observation-list";
import { PhotoDisplayToggle } from "@/components/media/photo-display-toggle";

function countText(o: ObservationRow): string {
  if (o.presence === "absent") return "見つからず";
  if (o.count_basis === "not_counted") return o.abundance_text ?? "数えていない";
  const basis = o.count_basis === "exact" ? "" : `（${COUNT_BASIS_LABELS[o.count_basis]}）`;
  return `${o.count_value} 個体${basis}`;
}

export default async function SurveyPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ photo?: string; corrected?: string | string[] }>;
}) {
  const { id } = await params;
  const { photo, corrected } = await searchParams;
  if (!z.uuid().safeParse(id).success) notFound();

  const { user, supabase } = await verifySession();
  const route = await getSessionRoute(supabase, id);
  if (!route) notFound();
  if (route.kind === "viewer") return <ViewerSessionDetail payload={route.payload} />;
  const { survey } = route;

  const isV2 = survey.authz_version === 2;
  const state = surveyLifecycle(survey);
  const archived = state === "archived";
  const timeIdentity = !isV2 ? await surveyTimeActor(supabase, user) : null;
  const canReadTimeHistory =
    !!timeIdentity && eligibleSurveyTimeOwner(user.id, timeIdentity.actor, survey);
  const canCorrectTime = false;
  // The parameter identifies an event; current target ownership and RLS must prove success.
  const correctionConfirmed =
    canReadTimeHistory && (await hasSurveyTimeEvent(supabase, survey.id, corrected));
  const [
    catalog,
    summary,
    entry,
    canManagePlace,
    { data: observations },
    { data: archivedObservations },
  ] = await Promise.all([
    isV2 ? Promise.resolve(null) : getSurveyPlaceCatalog(supabase, survey),
    isV2 ? getSessionPlaceSummary(supabase, survey.id) : Promise.resolve(null),
    isV2 ? getSessionEntryPlaceCatalog(supabase, survey.id) : Promise.resolve(null),
    isV2 ? canManageSurveyPlaceCorrection(supabase, survey.id) : Promise.resolve(!archived),
    supabase
      .from("observations")
      .select("*")
      .eq("survey_id", survey.id)
      .is("archived_at", null)
      .order("observed_at", { ascending: false }),
    !isV2
      ? supabase
          .from("observations")
          .select(
            "id, observed_at, current_vernacular_name, current_scientific_name, surveys!inner(authz_version)",
          )
          .eq("survey_id", survey.id)
          .eq("surveys.authz_version", 1)
          .not("archived_at", "is", null)
          .order("observed_at", { ascending: false })
      : Promise.resolve({ data: [] }),
  ]);

  const site = catalog?.site;
  const safeField = summary?.fields.find((field) => field.id === summary.field_id);

  const observationIds = (observations ?? []).map((o) => o.id);
  const { data: assets } =
    !isV2 && observationIds.length > 0
      ? await supabase
          .from("media_assets")
          .select("*")
          .in("observation_id", observationIds)
          .is("archived_at", null)
          .order("display_order")
          .order("created_at")
          .order("id")
      : { data: [] };
  const displayMode = photoDisplayMode((await cookies()).get(PHOTO_DISPLAY_COOKIE)?.value);
  const assetsToResolve = selectMediaForDisplay(assets ?? [], displayMode, {
    assetId: photo,
  });
  const originalImageAssetIds = imageDerivativeAssetIds(assetsToResolve);
  const { data: derivatives } =
    !isV2 && originalImageAssetIds.length > 0
      ? await supabase
          .from("media_derivatives")
          .select("*")
          .in("media_asset_id", originalImageAssetIds)
          .eq("kind", "thumbnail")
          .eq("profile_version", IMAGE_DERIVATIVE_PROFILE_VERSION)
      : { data: [] };
  const resolved =
    assetsToResolve.length > 0
      ? await resolveMediaForDisplay(supabase, assetsToResolve, {
          derivatives: derivatives ?? [],
          preferredDerivative: "thumbnail",
        })
      : [];
  const resolvedById = new Map(resolved.map((media) => [media.id, media]));
  const media = mediaWithoutSignedUrls(assets ?? []).map(
    (asset) => resolvedById.get(asset.id) ?? asset,
  );

  const mediaByObservation = new Map<string, typeof media>();
  for (const m of media) {
    if (!m.observation_id) continue;
    const list = mediaByObservation.get(m.observation_id) ?? [];
    list.push(m);
    mediaByObservation.set(m.observation_id, list);
  }

  const legacyTree = flattenLocationTree(buildLocationTree(catalog?.locations ?? []));
  const options = isV2
    ? entry
      ? selectablePlaceOptions(entry.locations)
      : []
    : legacyTree.map((location) => ({
        id: location.id,
        label: locationLabel(location),
        depth: location.depth,
      }));
  const labelOf = new Map(
    (isV2 ? (summary?.locations ?? []) : legacyTree).map((location) => [
      location.id,
      locationLabel(location),
    ]),
  );
  const referencePoints = isV2
    ? []
    : [
        ...(site && site.reference_latitude !== null && site.reference_longitude !== null
          ? [{ label: site.name, lat: site.reference_latitude, lon: site.reference_longitude }]
          : []),
        ...legacyTree
          .filter(
            (location) =>
              location.reference_latitude !== null && location.reference_longitude !== null,
          )
          .map((location) => ({
            label: locationLabel(location),
            lat: location.reference_latitude!,
            lon: location.reference_longitude!,
          })),
      ];
  const surveyLocationId = isV2 ? summary?.survey_location_id : survey.location_id;
  const surveyLocation = surveyLocationId ? labelOf.get(surveyLocationId) : null;
  const open = state === "open";
  const canEnterObservations = isV2 && open && entry !== null;
  const mediaFeatures = nativeMediaFeatures();
  const confirmList = isV2 && user.is_anonymous === false && ownerObservationListResumeEnabled();
  const generateThumbnail = isV2 && user.is_anonymous === false && nativeThumbnailAllowed(user.id);
  const observationContent = (o: ObservationRow) => (
    <div className="min-w-0 flex-1">
      <span className="flex items-baseline justify-between gap-2">
        <span className="text-base">
          {o.current_vernacular_name || o.current_scientific_name || "（名前未記入）"}
        </span>
        <span className="text-sm">{countText(o)}</span>
      </span>
      <span className="block text-xs opacity-60">
        {formatInstant(o.observed_at, survey.time_zone, false)}
        {o.location_id
          ? ` ・ ${labelOf.get(o.location_id) ?? "地点"}`
          : isV2
            ? " ・ サイト全体"
            : ""}
        {o.taxonomic_group ? ` ・ ${o.taxonomic_group}` : ""}
        {` ・ ${PRESENCE_LABELS[o.presence]}`}
        {` ・ ${IDENTIFICATION_STATUS_LABELS[o.identification_status]}`}
      </span>
      {isV2 && process.env.V2_PREVIEW_ONLY_ENABLED === "true" && o.observer_id === user.id && (
        <OwnerPreviews first observation={o.id} images={displayMode !== "off"} />
      )}
      <ObservationContentStatus
        observation={o}
        mediaStatuses={(mediaByObservation.get(o.id) ?? []).map((asset) => asset.upload_status)}
      />
    </div>
  );

  return (
    <Page>
      <PageHeader
        title={isV2 ? (safeField?.name ?? "位置非公開") : (site?.name ?? "調査")}
        eyebrow={archived ? "調査（アーカイブ済み）" : open ? "調査（進行中）" : "調査（終了）"}
        back={{ href: "/", label: "ホーム" }}
      />
      {!isV2 ? (
        <p role="status">
          {V1_READ_ONLY_MESSAGE} {V1_MEDIA_PAUSED_MESSAGE}
        </p>
      ) : null}
      {isV2 &&
        survey.ended_at &&
        user.is_anonymous === false &&
        (await canUseLocalOriginalCustody()) && (
          <p role="status">
            調査が終了しました。
            <Link href="/my/original-custody" prefetch={false} className="text-accent underline">
              原本の保全・容量管理
            </Link>
            で保全状況を確認できます。
          </p>
        )}
      {correctionConfirmed ? <p role="status">{SURVEY_TIME_SUCCESS}</p> : null}
      {archived && !isV2 ? (
        <p role="status">
          アーカイブ状態と記録は保持されています。移行準備中は復元・編集できません。
        </p>
      ) : null}
      {!isV2 && site ? (
        <Link href={`/sites/${site.id}`} className="text-sm text-accent">
          サイトの調査一覧
        </Link>
      ) : null}
      <p className="text-sm opacity-80" data-testid="survey-current-time">
        {isV2 && canManagePlace ? (
          <Link href={`/surveys/${survey.id}/place`} className="float-right text-accent">
            場所を訂正
          </Link>
        ) : null}
        {isV2 ? (
          <>
            開始: {formatInstant(survey.started_at, survey.time_zone)}
            {survey.ended_at ? (
              <> ・ 記録受付終了: {formatInstant(survey.ended_at, survey.time_zone, false)}</>
            ) : null}
            {survey.ended_at || survey.archived_at ? (
              <>
                <br />
                現地終了時刻:{" "}
                {survey.field_ended_at
                  ? formatInstant(survey.field_ended_at, survey.time_zone, false)
                  : "不明"}
              </>
            ) : null}
          </>
        ) : (
          <>
            {formatInstant(survey.started_at, survey.time_zone)}
            {survey.ended_at
              ? ` 〜 ${formatInstant(survey.ended_at, survey.time_zone, false)}`
              : ""}
          </>
        )}
        <br />
        {surveyLocation ?? "サイト全体"}
        {survey.weather ? ` ・ ${survey.weather}` : ""}
        {survey.air_temperature_c !== null ? ` ・ ${survey.air_temperature_c}℃` : ""}
      </p>

      {canReadTimeHistory ? (
        <Link href={`/surveys/${survey.id}/time`} className="text-sm text-accent">
          {canCorrectTime ? "調査日時を訂正" : "調査日時の訂正履歴"}
        </Link>
      ) : null}

      <QueuePanel surveyId={survey.id} readOnly={!isV2 || archived || entry === null} />

      {isV2 && user.is_anonymous === false && testDeleteUiEnabled() ? (
        <Link href="/my/test-records" prefetch={false} className="text-accent underline">
          調査を横断して自分の観察を探す
        </Link>
      ) : null}
      {canEnterObservations ? (
        <Card title="観察を追加">
          <ObservationForm
            surveyId={survey.id}
            authzVersion={survey.authz_version}
            timeZone={survey.time_zone}
            defaultLocationId={isV2 ? (entry?.survey_location_id ?? null) : survey.location_id}
            options={options}
            referencePoints={referencePoints}
            allowMedia={!isV2}
            nativeMediaGuide={isV2 && nativeMediaFeatures().upload}
            vaultFirstCapture={isV2 && vaultFirstCaptureEnabled()}
            recoverOriginalOperations={isV2 && process.env.V2_PREVIEW_ONLY_ENABLED === "true"}
          />
        </Card>
      ) : null}

      {confirmList ? (
        <OwnerObservationList
          key={survey.id}
          account={user.id}
          survey={survey.id}
          rows={(observations ?? []).map((o) => ({ id: o.id, content: observationContent(o) }))}
          photoControls={<PhotoDisplayToggle mode={displayMode} />}
          showThumbnail={displayMode !== "off"}
          generateThumbnail={generateThumbnail}
        />
      ) : (
        <Card title={`観察（${observations?.length ?? 0} 件）`}>
          {isV2 ? <PhotoDisplayToggle mode={displayMode} /> : null}
          {observations && observations.length > 0 ? (
            <ul className="divide-y divide-current/10">
              {observations.map((o) => (
                <li key={o.id}>
                  <div className="py-3">
                    <Link
                      href={`/observations/${o.id}/edit`}
                      className={isV2 ? "flex items-start gap-3" : "block"}
                    >
                      {isV2 && (mediaFeatures.upload || mediaFeatures.delivery) ? (
                        <NativeMediaSummary
                          observationId={o.id}
                          deliveryEnabled={mediaFeatures.delivery}
                          showThumbnail={displayMode !== "off"}
                          generateThumbnail={generateThumbnail}
                        />
                      ) : null}
                      {observationContent(o)}
                    </Link>
                    {!isV2 ? <p>{V1_MEDIA_PAUSED_MESSAGE}</p> : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState>観察はまだありません。</EmptyState>
          )}
        </Card>
      )}

      {!isV2 ? (
        <>
          <Link href={`/surveys/${survey.id}/place`}>場所の訂正履歴</Link>
          <V1ArchiveHistory
            client={supabase}
            id={survey.id}
            kind="survey"
            timeZone={survey.time_zone}
          />
        </>
      ) : null}
      {!isV2 && archivedObservations && archivedObservations.length > 0 ? (
        <Card title="アーカイブ済みの観察">
          <ul className="divide-y divide-current/10">
            {archivedObservations.map((observation) => (
              <li key={observation.id}>
                <Link href={`/observations/${observation.id}/edit`} className="block py-3">
                  {observation.current_vernacular_name ||
                    observation.current_scientific_name ||
                    "（名前未記入）"}
                  <span className="block text-xs opacity-60">
                    {formatInstant(observation.observed_at, survey.time_zone, false)} ・
                    アーカイブ済み
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </Page>
  );
}
