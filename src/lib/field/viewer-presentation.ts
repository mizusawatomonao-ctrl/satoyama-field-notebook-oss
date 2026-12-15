import type { ViewerObservation, ViewerPlace } from "./session-viewer-contract";
import { COUNT_BASIS_LABELS, IDENTIFICATION_STATUS_LABELS } from "./schemas";

export function viewerPlaceLabel(place: ViewerPlace) {
  const location = place.location;
  // A null safe Location may also mean its display is unavailable; infer no place detail.
  return location
    ? `${place.field_name} ・ ${location.code ? `${location.code} ` : ""}${location.name}${location.archived ? "（アーカイブ済み）" : ""}`
    : place.field_name;
}

export function viewerCountText(observation: ViewerObservation) {
  if (observation.presence === "absent") return "見つからず";
  if (observation.count_basis === "not_counted")
    return observation.abundance_text ?? "数えていない";
  const basis =
    observation.count_basis === "exact" ? "" : `（${COUNT_BASIS_LABELS[observation.count_basis]}）`;
  return `${observation.count_value} 個体${basis}`;
}

export function participantIdentificationLabel(
  status: ViewerObservation["participant_entered_identification_status"],
) {
  return `同定状態（参加者入力）：${IDENTIFICATION_STATUS_LABELS[status]}`;
}
