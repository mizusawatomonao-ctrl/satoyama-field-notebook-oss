"use client";

import { useState } from "react";
import { Field, inputClass } from "@/components/ui";

export type SiteOption = { id: string; name: string };
export type LocationOption = { id: string; site_id: string; label: string; depth: number };

/** Site select + location select filtered to the chosen site. */
export function PlaceSelect({
  sites,
  locations,
  initialSiteId,
  initialLocationId,
  lockSite = false,
}: {
  sites: SiteOption[];
  locations: LocationOption[];
  initialSiteId: string | null;
  initialLocationId: string | null;
  lockSite?: boolean;
}) {
  const [siteId, setSiteId] = useState(initialSiteId ?? "");
  const filtered = locations.filter((l) => l.site_id === siteId);
  return (
    <>
      {lockSite ? (
        <input type="hidden" name="site_id" value={siteId} />
      ) : (
        <Field label="サイト">
          <select
            name="site_id"
            value={siteId}
            onChange={(e) => setSiteId(e.target.value)}
            className={inputClass}
            required
          >
            <option value="">選択してください</option>
            {sites.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </Field>
      )}
      <Field label="地点">
        <select
          name="location_id"
          key={siteId}
          defaultValue={siteId === initialSiteId ? (initialLocationId ?? "") : ""}
          className={inputClass}
        >
          <option value="">（サイト全体／地点なし）</option>
          {filtered.map((l) => (
            <option key={l.id} value={l.id}>
              {"　".repeat(l.depth)}
              {l.label}
            </option>
          ))}
        </select>
      </Field>
    </>
  );
}
