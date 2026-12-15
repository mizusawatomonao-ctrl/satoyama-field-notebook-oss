import { notFound } from "next/navigation";
import { z } from "zod";
import { verifySession } from "@/lib/auth/dal";
import { surveyPlaceWriteError } from "@/lib/field/archive-write-guard";
import {
  canManageSurveyPlaceCorrection,
  getSessionEntryPlaceCatalog,
  getSessionPlaceSummary,
} from "@/lib/field/session-place";
import { getSiteCatalog, isLegacySurveyCorrectionFlow, listSites } from "@/lib/field/site-access";
import { composeSurveyCorrectionChoices } from "@/lib/field/safe-place-options";
import { locationLabel } from "@/lib/field/locations";
import { CorrectSurveyPlaceForm } from "@/components/place/correct-place-forms";
import { PlaceHistory } from "@/components/place/place-history";
import { loadPlaceNames } from "@/lib/field/place-names";
import { Card, Page, PageHeader } from "@/components/ui";

export default async function CorrectSurveyPlacePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ corrected?: string }>;
}) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();
  const { corrected } = await searchParams;
  const { supabase } = await verifySession();
  const [summary, canManage] = await Promise.all([
    getSessionPlaceSummary(supabase, id),
    canManageSurveyPlaceCorrection(supabase, id),
  ]);
  if (!summary && !canManage) notFound();

  const lifecycleError = canManage ? await surveyPlaceWriteError(supabase, id) : null;
  const entry = canManage ? await getSessionEntryPlaceCatalog(supabase, id) : null;
  const legacyCorrectionFlow =
    canManage && summary
      ? await isLegacySurveyCorrectionFlow(supabase, id, summary.field_id)
      : false;
  const accessibleSites = canManage ? await listSites(supabase) : [];
  const catalogs = await Promise.all(
    accessibleSites.map((site) => getSiteCatalog(supabase, site.id)),
  );
  const independentlyAccessible = catalogs.filter(
    (catalog) => catalog && (catalog.site.authz_version === 2 || legacyCorrectionFlow),
  );
  const choices = composeSurveyCorrectionChoices(
    summary,
    entry,
    independentlyAccessible.flatMap((catalog) =>
      catalog
        ? [
            {
              site: { id: catalog.site.id, name: catalog.site.name },
              locations: catalog.locations.map((location) => ({
                id: location.id,
                site_id: location.site_id,
                parent_location_id: location.parent_location_id,
                code: location.code,
                name: location.name,
                selectable: location.archived_at === null,
              })),
            },
          ]
        : [],
    ),
  );
  const currentField = summary?.fields.find((field) => field.id === summary.field_id);
  const currentLocation = summary?.locations.find(
    (location) => location.id === summary.survey_location_id,
  );
  const { data: placeEvents } = canManage
    ? await supabase
        .from("place_change_events")
        .select("*")
        .eq("entity_type", "survey")
        .eq("survey_id", id)
        .order("changed_at", { ascending: false })
    : { data: [] };
  const { data: survey } = canManage
    ? await supabase.from("surveys").select("time_zone").eq("id", id).maybeSingle()
    : { data: null };
  const history = canManage ? (placeEvents ?? []) : [];
  const names = canManage
    ? await loadPlaceNames(supabase, {
        siteIds: [
          ...new Set(
            history
              .flatMap((event) => [event.old_site_id, event.new_site_id])
              .filter((value): value is string => !!value),
          ),
        ],
        locationIds: [
          ...new Set(
            history
              .flatMap((event) => [event.old_location_id, event.new_location_id])
              .filter((value): value is string => !!value),
          ),
        ],
        userIds: [...new Set(history.map((event) => event.changed_by))],
      })
    : null;
  return (
    <Page>
      <PageHeader
        title="調査場所を訂正"
        back={{ href: summary ? `/surveys/${id}` : "/", label: summary ? "調査に戻る" : "ホーム" }}
      />
      {lifecycleError ? <p role="status">{lifecycleError}</p> : null}
      {corrected === "1" && canManage && !lifecycleError && !legacyCorrectionFlow ? (
        <p role="status">場所の訂正を記録しました。</p>
      ) : null}
      {summary ? (
        <p className="text-sm">
          現在の場所: {currentField?.name ?? "位置非公開"}／
          {currentLocation
            ? locationLabel(currentLocation)
            : summary.survey_location_id
              ? "非公開地点"
              : "地点なし"}
        </p>
      ) : (
        <p className="text-sm">
          現在の場所の詳細は、このアカウントのデータ閲覧権限では表示できません。
        </p>
      )}
      <p className="text-sm opacity-80">
        入力ミスの訂正用です。元の値・新しい値・日時・ユーザー・理由が履歴として残り、削除はできません。
        フィールドを変える場合、元のフィールドの地点が付いた観察が残っていると訂正できません。
      </p>
      {!lifecycleError && canManage && choices.sites.length > 0 ? (
        <Card>
          <CorrectSurveyPlaceForm
            surveyId={id}
            sites={choices.sites}
            locations={choices.locations}
            currentSiteId={choices.initialSiteId}
            currentLocationId={choices.initialLocationId}
          />
        </Card>
      ) : canManage && !lifecycleError ? (
        <p>訂正先として選択できるフィールドがありません。</p>
      ) : null}
      {canManage && names ? (
        <Card title="調査の場所訂正履歴">
          <PlaceHistory
            events={history}
            timeZone={survey?.time_zone ?? "Asia/Tokyo"}
            names={names}
          />
        </Card>
      ) : null}
    </Page>
  );
}
