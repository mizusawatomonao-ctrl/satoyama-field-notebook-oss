/**
 * Application compatibility types, including existing media/JSON refinements.
 * Rows are type aliases (not interfaces) because supabase-js requires an
 * implicit index signature (Record<string, unknown>).
 * Site types and new RPCs derive from database.generated.ts, generated locally:
 * pnpm exec supabase gen types typescript --local --schema public --schema private
 * Redirect that output to database.generated.ts after applying local migrations.
 */
import type { Database as GeneratedDatabase, Json } from "./database.generated";
import type { StoredRawTags } from "@/lib/media/metadata/evidence-serialization";
import type { MediaDerivativeKind } from "@/lib/media/derivatives";

/** Legacy profile display value. Never use this type as administrator authority. */
export type ProfileRole = "admin" | "member";

export type ParticipantKind = "guest" | "account";
export type ParticipantStatus = "active" | "claimed" | "disabled" | "retained";
export type ParticipantAuthKind = "anonymous" | "permanent";
export type DeviceInstallationState = "active" | "retired" | "revoked" | "anonymized";
export type SecurityAuditActorKind = "system" | "participant";
export type SecurityAuditAction =
  GeneratedDatabase["public"]["Enums"]["security_audit_action"] | "program_name_corrected";
export type SecurityAuditTargetType =
  GeneratedDatabase["public"]["Enums"]["security_audit_target_type"];

export type ProgramState = "active" | "archived";
export type ProgramRole = "leader";
export type SessionMembershipRole = "viewer" | "contributor";
export type SessionMembershipStatus = "active" | "revoked";
export type SessionMembershipEventAction = "granted" | "role_changed" | "revoked";

export type LocationType =
  "area" | "subarea" | "route" | "transect" | "camera_station" | "monitoring_point" | "other";

export type IdentificationStatus = "unidentified" | "provisional" | "confirmed";
export type ObservationVisibility = "private" | "members" | "public";
export type LocationVisibility = "exact" | "approximate" | "hidden";
export type ObservationPresence = "present" | "absent" | "uncertain";
export type CountBasis = "exact" | "estimate" | "minimum" | "not_counted";

export type MediaType = "image" | "video";
export type { MediaDerivativeKind } from "@/lib/media/derivatives";
export type UploadStatus = "pending" | "uploaded" | "failed";
export type CaptureTimeSource =
  | "device_file_time"
  | "exif"
  | "exif_assumed_zone"
  | "container_metadata"
  | "overlay"
  | "filename"
  | "supporting_evidence"
  | "manual";
export type MediaRole = "original" | "supporting_evidence";
export type ObservedAtSource =
  | "device_clock"
  | "exif"
  | "exif_assumed_zone"
  | "filename"
  | "file_time"
  | "supporting_evidence"
  | "manual"
  | "unknown";

export type MediaMetadataExtractionRow = {
  id: string;
  owner_id: string;
  media_asset_id: string;
  extracted_at: string;
  extractor: string;
  extractor_version: string;
  datetime_original_raw: string | null;
  offset_time_original_raw: string | null;
  subsec_time_original_raw: string | null;
  gps_latitude: number | null;
  gps_longitude: number | null;
  gps_altitude_m: number | null;
  gps_img_direction: number | null;
  make: string | null;
  model: string | null;
  focal_length_mm: number | null;
  f_number: number | null;
  exif_width: number | null;
  exif_height: number | null;
  orientation: number | null;
  file_last_modified: string | null;
  filename_datetime_raw: string | null;
  filename_pattern: string | null;
  filename_time_basis: "local" | "utc" | "unknown" | null;
  raw_tags: StoredRawTags;
  checksum_sha256: string | null;
  created_at: string;
};

export type ObservationTimeChangeEventRow = {
  id: string;
  owner_id: string;
  observation_id: string;
  old_observed_at: string;
  new_observed_at: string;
  old_source: ObservedAtSource;
  new_source: ObservedAtSource;
  changed_by: string;
  changed_at: string;
  reason: string;
};

export type ObservationSurveyChangeEventRow = {
  id: string;
  observation_id: string;
  owner_id: string;
  old_survey_id: string;
  new_survey_id: string;
  changed_by: string;
  changed_at: string;
  reason: string;
  request_id: string;
};

export type V1ObservationSurveyTarget = {
  survey_id: string;
  site_id: string;
  site_name: string;
  started_at: string;
  ended_at: string | null;
  time_zone: string;
};

export type MediaAssetRow = {
  id: string;
  owner_id: string;
  observation_id: string | null;
  client_sync_id: string;
  media_type: MediaType;
  storage_bucket: string;
  storage_path: string;
  mime_type: string;
  file_size_bytes: number;
  original_filename: string | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  captured_at: string | null;
  captured_at_source: CaptureTimeSource | null;
  checksum_sha256: string | null;
  upload_status: UploadStatus;
  uploaded_at: string | null;
  display_order: number;
  is_cover: boolean;
  media_role: MediaRole;
  evidence_kind: string | null;
  source_media_asset_id: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
};

export type MediaDerivativeRow = {
  media_asset_id: string;
  kind: MediaDerivativeKind;
  profile_version: number;
  storage_path: string;
  mime_type: string;
  width: number;
  height: number;
  byte_size: number;
  source_time_ms: number | null;
  generated_at: string;
};

export type PlaceChangeEntity = "survey" | "observation";

export type PlaceChangeEventRow = {
  id: string;
  owner_id: string;
  entity_type: PlaceChangeEntity;
  survey_id: string | null;
  observation_id: string | null;
  old_site_id: string | null;
  new_site_id: string | null;
  old_location_id: string | null;
  new_location_id: string | null;
  changed_by: string;
  changed_at: string;
  reason: string;
};

export type SurveyRow = {
  id: string;
  owner_id: string;
  observer_id: string;
  site_id: string;
  location_id: string | null;
  started_at: string;
  ended_at: string | null;
  field_ended_at: string | null;
  field_end_version: number;
  time_zone: string;
  client_sync_id: string | null;
  weather: string | null;
  air_temperature_c: number | null;
  notes: string | null;
  archived_at: string | null;
  program_id: string | null;
  authz_version: 1 | 2;
  creator_participant_id: string;
  created_at: string;
  updated_at: string;
};

export type ObservationRow = {
  id: string;
  owner_id: string;
  observer_id: string;
  survey_id: string;
  location_id: string | null;
  observed_at: string;
  observed_at_source: ObservedAtSource;
  client_sync_id: string | null;
  current_scientific_name: string | null;
  current_vernacular_name: string | null;
  taxonomic_group: string | null;
  presence: ObservationPresence;
  count_value: number | null;
  count_basis: CountBasis;
  abundance_text: string | null;
  notes: string | null;
  identification_status: IdentificationStatus;
  observation_visibility: ObservationVisibility;
  location_visibility: LocationVisibility;
  archived_at: string | null;
  creator_participant_id: string;
  created_at: string;
  updated_at: string;
};

export type ProfileRow = {
  id: string;
  display_name: string;
  role: ProfileRole;
  created_at: string;
  updated_at: string;
};

export type ParticipantRow = {
  id: string;
  origin_kind: ParticipantKind;
  current_kind: ParticipantKind;
  status: ParticipantStatus;
  legacy_profile_id: string | null;
  created_at: string;
  updated_at: string;
};

export type ParticipantAuthBindingRow = {
  id: string;
  auth_subject: string;
  auth_user_id: string | null;
  participant_id: string;
  auth_kind: ParticipantAuthKind;
  binding_epoch: number;
  bound_at: string;
  revoked_at: string | null;
  revoke_reason: string | null;
};

export type GlobalAdministratorRow = {
  id: string;
  participant_id: string;
  granted_at: string;
  grant_reason: string;
  granted_by_participant_id: string | null;
  revoked_at: string | null;
  revoke_reason: string | null;
  revoked_by_participant_id: string | null;
};

export type AuditEventRow = {
  id: string;
  action: SecurityAuditAction;
  actor_kind: SecurityAuditActorKind;
  actor_participant_id: string | null;
  actor_auth_subject: string | null;
  actor_binding_id: string | null;
  actor_binding_epoch: number | null;
  target_type: SecurityAuditTargetType;
  target_id: string;
  occurred_at: string;
  reason: string;
  correlation_id: string;
};

export type ProgramRow = {
  id: string;
  name: string;
  state: ProgramState;
  created_by_participant_id: string;
  created_at: string;
  archived_at: string | null;
  archived_by_participant_id: string | null;
  archive_reason: string | null;
};

export type ProgramRoleRow = {
  id: string;
  program_id: string;
  participant_id: string;
  role: ProgramRole;
  valid_from: string;
  valid_until: string | null;
  granted_at: string;
  grant_reason: string;
  granted_by_participant_id: string;
  revoked_at: string | null;
  revoke_reason: string | null;
  revoked_by_participant_id: string | null;
};

export type SessionMembershipRow = {
  survey_id: string;
  participant_id: string;
  role: SessionMembershipRole;
  status: SessionMembershipStatus;
  valid_from: string;
  valid_until: string | null;
  generation: number;
  granted_at: string;
  granted_by_participant_id: string;
  grant_reason: string;
  revoked_at: string | null;
  revoked_by_participant_id: string | null;
  revoke_reason: string | null;
  updated_at: string;
};

export type SessionMembershipEventRow = {
  id: string;
  survey_id: string;
  participant_id: string;
  action: SessionMembershipEventAction;
  role_before: SessionMembershipRole | null;
  role_after: SessionMembershipRole | null;
  status_before: SessionMembershipStatus | null;
  status_after: SessionMembershipStatus;
  valid_from: string;
  valid_until: string | null;
  generation: number;
  actor_participant_id: string;
  occurred_at: string;
  reason: string;
};

export type CurrentParticipant = {
  participant_id: string;
  binding_id: string;
  binding_epoch: number;
  auth_kind: ParticipantAuthKind;
  origin_kind: ParticipantKind;
  current_kind: ParticipantKind;
};

export type DeviceInstallationRow = {
  id: string;
  installation_id: string;
  auth_context_id: string;
  participant_id: string;
  binding_id: string;
  binding_epoch: number;
  auth_kind: ParticipantAuthKind;
  state: DeviceInstallationState;
  created_at: string;
  last_activity_at: string;
  retired_at: string | null;
  revoked_at: string | null;
  replacement_id: string | null;
};

export type DeviceInstallationContext = {
  installation_id: string;
  auth_context_id: string;
  participant_id: string;
  binding_id: string;
  binding_epoch: number;
  auth_kind: ParticipantAuthKind;
  context_state: DeviceInstallationState;
};

export type SiteRow = GeneratedDatabase["public"]["Tables"]["sites"]["Row"];

export type LocationRow = {
  id: string;
  site_id: string;
  parent_location_id: string | null;
  location_type: LocationType;
  code: string | null;
  name: string;
  reference_latitude: number | null;
  reference_longitude: number | null;
  geometry_note: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
};

export type Database = {
  public: {
    Tables: {
      profiles: {
        Row: ProfileRow;
        Insert: Record<string, never>;
        Update: Pick<Partial<ProfileRow>, "display_name">;
        Relationships: [];
      };
      participants: {
        Row: ParticipantRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      participant_auth_bindings: {
        Row: ParticipantAuthBindingRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      device_installations: {
        Row: DeviceInstallationRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      global_administrators: {
        Row: GlobalAdministratorRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      audit_events: {
        Row: AuditEventRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      programs: {
        Row: ProgramRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      program_roles: {
        Row: ProgramRoleRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      session_memberships: {
        Row: SessionMembershipRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      session_membership_events: {
        Row: SessionMembershipEventRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      sites: {
        Row: SiteRow;
        Insert: Partial<Omit<SiteRow, "name">> & Pick<SiteRow, "name">;
        Update: Partial<SiteRow>;
        Relationships: [];
      };
      locations: {
        Row: LocationRow;
        Insert: Partial<Omit<LocationRow, "site_id" | "name">> &
          Pick<LocationRow, "site_id" | "name">;
        Update: Partial<LocationRow>;
        Relationships: [];
      };
      surveys: {
        Row: SurveyRow;
        Insert: Partial<Omit<SurveyRow, "site_id">> & Pick<SurveyRow, "site_id">;
        Update: Partial<SurveyRow>;
        Relationships: [];
      };
      observations: {
        Row: ObservationRow;
        Insert: Partial<Omit<ObservationRow, "survey_id">> & Pick<ObservationRow, "survey_id">;
        Update: Partial<ObservationRow>;
        Relationships: [];
      };
      media_assets: {
        Row: MediaAssetRow;
        Insert: Partial<MediaAssetRow> &
          Pick<
            MediaAssetRow,
            "client_sync_id" | "media_type" | "storage_path" | "mime_type" | "file_size_bytes"
          >;
        Update: Partial<MediaAssetRow>;
        Relationships: [];
      };
      media_derivatives: {
        Row: MediaDerivativeRow;
        Insert: Partial<MediaDerivativeRow> &
          Pick<
            MediaDerivativeRow,
            | "media_asset_id"
            | "kind"
            | "profile_version"
            | "storage_path"
            | "mime_type"
            | "width"
            | "height"
            | "byte_size"
          >;
        Update: never;
        Relationships: [];
      };
      place_change_events: {
        Row: PlaceChangeEventRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      media_metadata_extractions: {
        Row: MediaMetadataExtractionRow;
        Insert: Partial<MediaMetadataExtractionRow> &
          Pick<MediaMetadataExtractionRow, "media_asset_id" | "extractor" | "extractor_version">;
        Update: never;
        Relationships: [];
      };
      observation_time_change_events: {
        Row: ObservationTimeChangeEventRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      observation_survey_change_events: {
        Row: ObservationSurveyChangeEventRow;
        Insert: never;
        Update: never;
        Relationships: [];
      };
      v1_archive_state_events: {
        Row: GeneratedDatabase["public"]["Tables"]["v1_archive_state_events"]["Row"];
        Insert: never;
        Update: never;
        Relationships: [];
      };
      survey_time_change_events: {
        Row: GeneratedDatabase["public"]["Tables"]["survey_time_change_events"]["Row"];
        Insert: never;
        Update: never;
        Relationships: GeneratedDatabase["public"]["Tables"]["survey_time_change_events"]["Relationships"];
      };
    };
    Views: Record<string, never>;
    Functions: SiteFunctions & {
      correct_unused_location: {
        Args: {
          p_site_id: string;
          p_location_id: string;
          p_parent_location_id: string | null;
          p_location_type: LocationType;
          p_code: string | null;
          p_name: string;
        };
        Returns: Json;
      };
      list_program_names_for_administration: {
        Args: Record<string, never>;
        Returns: Json;
      };
      correct_program_name: {
        Args: { p_program_id: string; p_expected_name: string; p_name: string; p_reason: string };
        Returns: undefined;
      };
      get_official_survey_edit_fields: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      update_official_survey_metadata: {
        Args: {
          p_survey_id: string;
          p_expected_updated_at: string;
          p_weather: string | null;
          p_air_temperature_c: number | null;
          p_notes: string | null;
        };
        Returns: undefined;
      };
      list_active_leader_programs_safe: {
        Args: Record<string, never>;
        Returns: Json;
      };
      list_leader_programs_for_session_management_safe: {
        Args: Record<string, never>;
        Returns: Json;
      };
      list_official_sessions_for_management_safe: {
        Args: { p_program_id: string };
        Returns: Json;
      };
      get_official_session_management_context: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      get_official_session_roster_safe: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      verify_participant_code_for_session: {
        Args: { p_survey_id: string; p_participant_code: string };
        Returns: boolean;
      };
      get_official_session_membership_reconciliation_receipt_safe: {
        Args: { p_survey_id: string; p_participant_code: string; p_expected_reason: string };
        Returns: Json;
      };
      correct_observation_survey_v1: {
        Args: {
          p_observation_id: string;
          p_old_survey_id: string;
          p_new_survey_id: string;
          p_reason: string;
          p_request_id: string;
        };
        Returns: string;
      };
      list_v1_observation_survey_targets: {
        Args: { p_observation_id: string };
        Returns: V1ObservationSurveyTarget[];
      };
      current_participant: {
        Args: Record<string, never>;
        Returns: CurrentParticipant[];
      };
      ensure_device_installation_context: {
        Args: { p_installation_id: string };
        Returns: DeviceInstallationContext[];
      };
      is_current_global_administrator: {
        Args: Record<string, never>;
        Returns: boolean;
      };
      grant_global_administrator: {
        Args: {
          p_participant_id: string;
          p_reason: string;
          p_correlation_id?: string | null;
        };
        Returns: string;
      };
      revoke_global_administrator: {
        Args: {
          p_participant_id: string;
          p_reason: string;
          p_correlation_id?: string | null;
        };
        Returns: undefined;
      };
      create_program: {
        Args: { p_name: string; p_reason: string; p_correlation_id?: string | null };
        Returns: string;
      };
      archive_program: {
        Args: { p_program_id: string; p_reason: string; p_correlation_id?: string | null };
        Returns: undefined;
      };
      grant_program_leader: {
        Args: {
          p_program_id: string;
          p_participant_id: string;
          p_valid_until: string | null;
          p_reason: string;
          p_correlation_id?: string | null;
        };
        Returns: string;
      };
      revoke_program_leader: {
        Args: {
          p_program_id: string;
          p_participant_id: string;
          p_reason: string;
          p_correlation_id?: string | null;
        };
        Returns: undefined;
      };
      create_official_survey: {
        Args: {
          p_program_id: string;
          p_site_id: string;
          p_location_id: string | null;
          p_started_at: string | null;
          p_time_zone: string | null;
          p_weather: string | null;
          p_air_temperature_c: number | null;
          p_notes: string | null;
          p_client_sync_id: string;
        };
        Returns: string;
      };
      end_official_survey: {
        Args: {
          p_survey_id: string;
          p_field_end_mode: "known" | "unknown";
          p_field_ended_at: string | null;
          p_field_end_unknown_reason: string | null;
          p_reason: string;
          p_operation_id: string;
        };
        Returns: Json;
      };
      correct_official_survey_field_end: {
        Args: {
          p_survey_id: string;
          p_expected_field_end_version: number;
          p_field_ended_at: string;
          p_source: string;
          p_reason: string;
          p_operation_id: string;
        };
        Returns: Json;
      };
      grant_session_membership: {
        Args: {
          p_survey_id: string;
          p_participant_id: string;
          p_role: SessionMembershipRole;
          p_valid_from: string | null;
          p_valid_until: string | null;
          p_reason: string;
        };
        Returns: number;
      };
      revoke_session_membership: {
        Args: { p_survey_id: string; p_participant_id: string; p_reason: string };
        Returns: number;
      };
      upgrade_survey_authorization: {
        Args: {
          p_survey_id: string;
          p_program_id: string;
          p_reason: string;
          p_correlation_id?: string | null;
        };
        Returns: undefined;
      };
      correct_survey_place: {
        Args: {
          p_survey_id: string;
          p_site_id: string;
          p_location_id: string | null;
          p_reason: string;
        };
        Returns: undefined;
      };
      correct_observation_place: {
        Args: { p_observation_id: string; p_location_id: string | null; p_reason: string };
        Returns: undefined;
      };
      correct_observation_time: {
        Args: {
          p_observation_id: string;
          p_observed_at: string;
          p_source: ObservedAtSource;
          p_reason: string;
        };
        Returns: undefined;
      };
    };
    Enums: {
      profile_role: ProfileRole;
      participant_kind: ParticipantKind;
      participant_status: ParticipantStatus;
      participant_auth_kind: ParticipantAuthKind;
      device_installation_state: DeviceInstallationState;
      security_audit_actor_kind: SecurityAuditActorKind;
      security_audit_action: SecurityAuditAction;
      security_audit_target_type: SecurityAuditTargetType;
      program_state: ProgramState;
      program_role: ProgramRole;
      session_membership_role: SessionMembershipRole;
      session_membership_status: SessionMembershipStatus;
      session_membership_event_action: SessionMembershipEventAction;
      location_type: LocationType;
      identification_status: IdentificationStatus;
      observation_visibility: ObservationVisibility;
      location_visibility: LocationVisibility;
      observation_presence: ObservationPresence;
      count_basis: CountBasis;
      media_type: MediaType;
      media_derivative_kind: MediaDerivativeKind;
      upload_status: UploadStatus;
      capture_time_source: CaptureTimeSource;
      place_change_entity: PlaceChangeEntity;
      media_role: MediaRole;
      observed_at_source: ObservedAtSource;
    };
    CompositeTypes: Record<string, never>;
  };
};

// Generated from the reset local schema. PostgreSQL accepts NULL arguments;
// the generator does not express that, so model it for these RPC signatures.
type SiteRpcNames =
  | "review_survey_time_v1"
  | "correct_survey_time_v1"
  | "archive_observation_v1"
  | "restore_observation_v1"
  | "archive_survey_v1"
  | "restore_survey_v1"
  | "list_accessible_sites_safe"
  | "get_site_safe_catalog"
  | "create_site_v2"
  | "update_site_safe"
  | "create_location_v2"
  | "update_location_safe"
  | "archive_site_v2"
  | "get_legacy_survey_place_catalog"
  | "get_session_place_summary"
  | "get_session_viewer_safe"
  | "get_session_survey_correction_history_safe"
  | "get_observation_survey_correction_history_safe"
  | "get_observation_media_creator_safe"
  | "get_session_lifecycle_provenance_safe"
  | "get_observation_viewer_safe"
  | "get_session_entry_place_catalog"
  | "can_manage_survey_place_correction"
  | "resolve_safe_place_history_labels"
  | "upgrade_site_authorization";
type SiteFunctions = {
  [K in SiteRpcNames]: {
    Args: {
      [A in keyof GeneratedDatabase["public"]["Functions"][K]["Args"]]:
        GeneratedDatabase["public"]["Functions"][K]["Args"][A] | null;
    };
    Returns: GeneratedDatabase["public"]["Functions"][K]["Returns"];
  };
};
