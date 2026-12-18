import { notFound, redirect } from "next/navigation";
import { isTransientAuthError } from "@/lib/auth/availability";
import { LOGIN_PATH } from "@/lib/auth/routes";
import { createClient } from "@/lib/supabase/server";
import { readSessionRouteMemberships } from "@/lib/field/session-route-access";
import { getSessionPlaceSummary } from "@/lib/field/session-place";
import {
  ownerOriginalCustodyEnabled,
  nativeThumbnailAllowed,
} from "@/lib/media/native-v2/features";
import { canUseLocalOriginalCustody } from "@/lib/original-vault/custody-features";
import { canUsePhotoCustodyTrial } from "@/lib/photo-custody/trial-access";
import { UnifiedOriginalCustody } from "@/components/field/unified-original-custody";
import { buttonClass, Page, PageHeader } from "@/components/ui";

const header = <PageHeader title="原本の保全・容量管理" back={{ href: "/", label: "ホーム" }} />;

function retryPage() {
  return (
    <Page>
      {header}
      <p role="status">本人または調査を確認できませんでした。通信が戻ったら保全を再開できます。</p>
      <form action="/my/original-custody" method="get">
        <button type="submit" className={buttonClass}>
          本人確認して保全を再開
        </button>
      </form>
    </Page>
  );
}

export default async function OriginalCustodyPage() {
  const supabase = await createClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();
  if (isTransientAuthError(error)) return retryPage();
  if (error || !user) redirect(LOGIN_PATH);
  if (user.is_anonymous !== false) notFound();
  const server = ownerOriginalCustodyEnabled();
  const local = await canUseLocalOriginalCustody();
  if (!server && !local) notFound();
  const memberships = await readSessionRouteMemberships(supabase);
  if (!memberships) return retryPage();
  const ids = memberships
    .filter((row) => row.role === "contributor" && row.status === "active")
    .map((row) => row.survey_id);
  const surveys = ids.length
    ? await supabase
        .from("surveys")
        .select("id, started_at, ended_at, time_zone")
        .in("id", ids)
        .eq("authz_version", 2)
        .order("started_at", { ascending: false })
    : { data: [], error: null };
  if (surveys.error) return retryPage();
  const rescue = local && (await canUsePhotoCustodyTrial());
  const namedSurveys = await Promise.all(
    (surveys.data ?? []).map(async (survey) => {
      const places = await getSessionPlaceSummary(supabase, survey.id);
      return {
        ...survey,
        name: places?.fields.find(({ id }) => id === places.field_id)?.name ?? null,
      };
    }),
  );

  return (
    <Page>
      {header}
      <UnifiedOriginalCustody
        account={user.id}
        surveys={namedSurveys}
        server={server}
        device={local}
        rescue={rescue}
        canGenerate={nativeThumbnailAllowed(user.id)}
        cleanup={local && server && process.env.LOCAL_ORIGINAL_CLEANUP_ENABLED === "true"}
      />
    </Page>
  );
}
