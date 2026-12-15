import {
  membershipStorageKey,
  membershipStoragePrefix,
  membershipSnapshotSchema,
  participantCodeSchema,
  readMembershipSnapshot,
  type MembershipSnapshot,
} from "./official-session-membership-contract";
type Store = Pick<Storage, "length" | "key" | "getItem" | "setItem" | "removeItem">;
export type SavedMembershipEvidence = {
  key: string;
  raw: string;
  snapshot: MembershipSnapshot | null;
};

export function loadMembershipEvidence(storage: Store, namespace: string, surveyId: string) {
  const prefix = `${membershipStoragePrefix}:${namespace}:${surveyId}:`;
  const saved: SavedMembershipEvidence[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const raw = storage.getItem(key);
    if (raw === null) continue;
    const code = key.slice(prefix.length);
    saved.push({
      key,
      raw,
      snapshot: participantCodeSchema.safeParse(code).success
        ? readMembershipSnapshot(raw, surveyId, code)
        : null,
    });
  }
  return saved;
}
export function persistMembershipEvidence(
  storage: Store,
  namespace: string,
  snapshot: MembershipSnapshot,
) {
  const s = membershipSnapshotSchema.parse(snapshot);
  const key = membershipStorageKey(namespace, s.survey_id, s.participant_code);
  // Never overwrite an unresolved (even corrupt) operation for this target.
  if (storage.getItem(key) !== null) throw new Error("Unresolved evidence");
  const raw = JSON.stringify(s);
  storage.setItem(key, raw);
  if (storage.getItem(key) !== raw) throw new Error("Evidence not persisted");
  return { key, raw, snapshot: s };
}
export function clearMembershipEvidence(storage: Store, saved: SavedMembershipEvidence) {
  if (storage.getItem(saved.key) !== saved.raw) return false;
  storage.removeItem(saved.key);
  return storage.getItem(saved.key) === null;
}
