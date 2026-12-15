import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/supabase/database.types";
import { formatInstant } from "@/lib/time/zoned";

/** Existing RLS is the sole disclosure boundary, including moved Observations. */
export async function V1ArchiveHistory({
  client,
  id,
  kind,
  timeZone,
}: {
  client: SupabaseClient<Database>;
  id: string;
  kind: "survey" | "observation";
  timeZone: string;
}) {
  const { data, error } = await client
    .from("v1_archive_state_events")
    .select("id, changed_at, new_archived_at, reason")
    .eq("entity_kind", kind)
    .eq(kind === "survey" ? "survey_id" : "observation_id", id)
    .order("changed_at", { ascending: false });
  return (
    <section aria-label="アーカイブ履歴">
      <h2>アーカイブ履歴</h2>
      {error ? (
        <p>履歴を取得できませんでした。</p>
      ) : data?.length ? (
        <ol>
          {data.map((event) => (
            <li key={event.id}>
              {formatInstant(event.changed_at, timeZone)} ・
              {event.new_archived_at ? "アーカイブ" : "復元"} ・ {event.reason}
            </li>
          ))}
        </ol>
      ) : (
        <p>記録されたアーカイブ履歴はありません。</p>
      )}
    </section>
  );
}
