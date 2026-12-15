"use client";

import { z } from "zod";
import { bindingKey } from "@/lib/installation/runtime";
import type { ActiveNamespace } from "@/lib/queue/db";

const evidence = z.strictObject({
  identity: z.string().min(1).max(320),
  matchedAt: z.iso.datetime({ offset: true }).nullable(),
  outcome: z.enum(["match", "mismatch", "read_failed"]),
});
type Evidence = z.infer<typeof evidence>;
const entries = z.array(evidence).max(10000);

function storageKey(owner: ActiveNamespace, kind: "server" | "vault") {
  return "satoyama.external-custody.v1:" + JSON.stringify([kind, bindingKey(owner)]);
}

/** Historical observations only. No clock, file or authorization here confers current proof. */
export function readCustodyHistory(owner: ActiveNamespace, kind: "server" | "vault") {
  try {
    const input = entries.parse(JSON.parse(localStorage.getItem(storageKey(owner, kind)) ?? "[]"));
    return new Map(input.map((entry) => [entry.identity, entry]));
  } catch {
    return new Map<string, Evidence>();
  }
}

export function rememberCustodyCheck(
  owner: ActiveNamespace,
  kind: "server" | "vault",
  identity: string,
  outcome: Evidence["outcome"],
  checkedAt: string,
) {
  const history = readCustodyHistory(owner, kind);
  const matchedAt = outcome === "match" ? checkedAt : (history.get(identity)?.matchedAt ?? null);
  history.delete(identity);
  history.set(identity, { identity, matchedAt, outcome });
  try {
    localStorage.setItem(
      storageKey(owner, kind),
      JSON.stringify([...history.values()].slice(-10000)),
    );
  } catch {
    // Browser storage can be unavailable or full. The export remains independent.
  }
  return history;
}

export function custodyHistoryIdentity(id: string, sha: string, size: number) {
  return JSON.stringify([id, sha, size]);
}
