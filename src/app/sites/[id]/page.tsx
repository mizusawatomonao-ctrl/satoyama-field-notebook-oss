import Link from "next/link";
import { upperCleanupEnabled } from "@/lib/test-delete/features";
import { UpperCleanupControl } from "@/components/field/upper-cleanup";
import { getSiteCatalog } from "@/lib/field/site-access";
import {
  hasVisibleV1SiteReference,
  SITE_EDIT_NOTICE,
  SITE_V1_REFERENCE_MESSAGE,
} from "@/lib/field/site-edit-access";
import { notFound } from "next/navigation";
import { z } from "zod";
import { verifySession } from "@/lib/auth/dal";
import { buildLocationTree, flattenLocationTree, locationLabel } from "@/lib/field/locations";
import { LOCATION_TYPE_LABELS } from "@/lib/field/schemas";
import { formatInstant } from "@/lib/time/zoned";
import { LocationForm } from "@/components/field/location-form";
import { V1_READ_ONLY_MESSAGE } from "@/lib/field/v1-read-only";
import { Card, EmptyState, Page, PageHeader, secondaryButtonClass } from "@/components/ui";

export default async function SitePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.uuid().safeParse(id).success) notFound();

  const { supabase } = await verifySession();
  const [catalog, { data: surveys }, { data: archivedSurveys }] = await Promise.all([
    getSiteCatalog(supabase, id),
    supabase
      .from("surveys")
      .select("id, started_at, ended_at, time_zone, location_id")
      .eq("site_id", id)
      .is("archived_at", null)
      .order("started_at", { ascending: false })
      .limit(20),
    supabase
      .from("surveys")
      .select("id, started_at, time_zone, location_id")
      .eq("site_id", id)
      .eq("authz_version", 1)
      .not("archived_at", "is", null)
      .order("started_at", { ascending: false }),
  ]);
  if (!catalog) notFound();
  const { site, locations } = catalog;
  const protectedReference = await hasVisibleV1SiteReference(supabase, site.id);
  const showCleanup = upperCleanupEnabled() && site.authz_version === 2 && !protectedReference;

  const tree = flattenLocationTree(buildLocationTree(locations ?? []));
  const options = tree.map((l) => ({ id: l.id, label: locationLabel(l), depth: l.depth }));
  const labelOf = new Map(tree.map((l) => [l.id, locationLabel(l)]));

  return (
    <Page>
      <PageHeader
        title={site.name}
        eyebrow="サイト"
        back={{ href: "/", label: "ホーム" }}
        action={
          protectedReference ? null : (
            <Link href={`/sites/${site.id}/edit`} className="shrink-0 text-sm text-accent">
              編集
            </Link>
          )
        }
      />
      {site.description ? <p className="text-sm opacity-80">{site.description}</p> : null}
      {protectedReference ? (
        <p role="status">{SITE_V1_REFERENCE_MESSAGE}</p>
      ) : (
        <div>
          <p className="text-xs opacity-70">{SITE_EDIT_NOTICE}</p>
          <Link href={`/sites/${site.id}/edit`} className={secondaryButtonClass}>
            サイトを編集（名前・説明）
          </Link>
        </div>
      )}

      {showCleanup ? (
        <UpperCleanupControl key={site.id} kind="site" targetId={site.id} targetLabel={site.name} />
      ) : null}
      <Card title="調査を開始">
        <p>{V1_READ_ONLY_MESSAGE} 新しい記録には公式Sessionを使用してください。</p>
      </Card>

      <Card title="地点（階層）">
        {tree.length > 0 ? (
          <ul>
            {tree.map((l) => (
              <li
                key={l.id}
                className="flex items-baseline gap-2 py-1"
                style={{ paddingLeft: `${l.depth * 1.25}rem` }}
              >
                <span className="text-base">{locationLabel(l)}</span>
                <span className="text-xs opacity-60">{LOCATION_TYPE_LABELS[l.location_type]}</span>
                {showCleanup ? (
                  <UpperCleanupControl
                    kind="location"
                    targetId={l.id}
                    targetLabel={locationLabel(l)}
                  />
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState>地点はまだありません。</EmptyState>
        )}
        <details className="mt-3 text-sm">
          <summary className={`${secondaryButtonClass} cursor-pointer list-none`}>
            地点を追加
          </summary>
          <div className="pt-2">
            <LocationForm siteId={site.id} options={options} />
          </div>
        </details>
      </Card>

      <Card title="最近の調査">
        {surveys && surveys.length > 0 ? (
          <ul className="divide-y divide-current/10">
            {surveys.map((s) => (
              <li key={s.id}>
                <Link href={`/surveys/${s.id}`} className="flex items-center justify-between py-3">
                  <span>
                    <span className="block text-base">
                      {formatInstant(s.started_at, s.time_zone, false)}
                    </span>
                    <span className="block text-xs opacity-60">
                      {s.location_id ? (labelOf.get(s.location_id) ?? "地点") : "サイト全体"}
                    </span>
                  </span>
                  <span className="text-xs">{s.ended_at ? "終了" : "進行中"}</span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState>調査はまだありません。</EmptyState>
        )}
      </Card>
      {archivedSurveys && archivedSurveys.length > 0 ? (
        <Card title="アーカイブ済みの調査">
          <ul className="divide-y divide-current/10">
            {archivedSurveys.map((survey) => (
              <li key={survey.id}>
                <Link href={`/surveys/${survey.id}`} className="block py-3">
                  {formatInstant(survey.started_at, survey.time_zone, false)}
                  <span className="block text-xs opacity-60">
                    {survey.location_id
                      ? (labelOf.get(survey.location_id) ?? "地点")
                      : "サイト全体"}{" "}
                    ・ アーカイブ済み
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
