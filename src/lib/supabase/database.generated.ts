export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  private: {
    Tables: {
      cutover_readiness_artifacts: {
        Row: {
          created_at: string;
          id: string;
          intended_program_id: string;
          manifest_digest_sha256: string;
          manifest_format_version: number;
          revision: number;
          survey_id: string;
          verified_at: string;
        };
        Insert: {
          created_at?: string;
          id?: string;
          intended_program_id: string;
          manifest_digest_sha256: string;
          manifest_format_version: number;
          revision: number;
          survey_id: string;
          verified_at: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          intended_program_id?: string;
          manifest_digest_sha256?: string;
          manifest_format_version?: number;
          revision?: number;
          survey_id?: string;
          verified_at?: string;
        };
        Relationships: [];
      };
      legacy_survey_cutover_completions: {
        Row: {
          actor_participant_id: string;
          actual_field_finish_known: boolean;
          correlation_id: string;
          creator_membership_generation: number;
          cutover_at: string;
          from_authz_version: number;
          legacy_ended_at: string | null;
          legacy_field_end_version: number;
          legacy_field_ended_at: string | null;
          legacy_started_at: string;
          manifest_digest_sha256: string;
          operation_id: string;
          program_id: string;
          readiness_id: string;
          recorded_creator_participant_id: string;
          survey_id: string;
          to_authz_version: number;
        };
        Insert: {
          actor_participant_id: string;
          actual_field_finish_known: boolean;
          correlation_id: string;
          creator_membership_generation: number;
          cutover_at: string;
          from_authz_version: number;
          legacy_ended_at?: string | null;
          legacy_field_end_version: number;
          legacy_field_ended_at?: string | null;
          legacy_started_at: string;
          manifest_digest_sha256: string;
          operation_id: string;
          program_id: string;
          readiness_id: string;
          recorded_creator_participant_id: string;
          survey_id: string;
          to_authz_version: number;
        };
        Update: {
          actor_participant_id?: string;
          actual_field_finish_known?: boolean;
          correlation_id?: string;
          creator_membership_generation?: number;
          cutover_at?: string;
          from_authz_version?: number;
          legacy_ended_at?: string | null;
          legacy_field_end_version?: number;
          legacy_field_ended_at?: string | null;
          legacy_started_at?: string;
          manifest_digest_sha256?: string;
          operation_id?: string;
          program_id?: string;
          readiness_id?: string;
          recorded_creator_participant_id?: string;
          survey_id?: string;
          to_authz_version?: number;
        };
        Relationships: [
          {
            foreignKeyName: "legacy_survey_cutover_completions_readiness_fk";
            columns: ["readiness_id", "survey_id", "program_id", "manifest_digest_sha256"];
            isOneToOne: false;
            referencedRelation: "cutover_readiness_artifacts";
            referencedColumns: ["id", "survey_id", "intended_program_id", "manifest_digest_sha256"];
          },
        ];
      };
      location_sensitive_details: {
        Row: {
          created_at: string;
          geometry_note: string | null;
          internal_notes: string | null;
          legacy_code: string | null;
          legacy_location_type: Database["public"]["Enums"]["location_type"] | null;
          legacy_name: string | null;
          legacy_parent_location_id: string | null;
          location_id: string;
          protected_label: string | null;
          reference_latitude: number | null;
          reference_longitude: number | null;
          sensitive_identifier: string | null;
          unreviewed_sensitive_text: string | null;
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          geometry_note?: string | null;
          internal_notes?: string | null;
          legacy_code?: string | null;
          legacy_location_type?: Database["public"]["Enums"]["location_type"] | null;
          legacy_name?: string | null;
          legacy_parent_location_id?: string | null;
          location_id: string;
          protected_label?: string | null;
          reference_latitude?: number | null;
          reference_longitude?: number | null;
          sensitive_identifier?: string | null;
          unreviewed_sensitive_text?: string | null;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          geometry_note?: string | null;
          internal_notes?: string | null;
          legacy_code?: string | null;
          legacy_location_type?: Database["public"]["Enums"]["location_type"] | null;
          legacy_name?: string | null;
          legacy_parent_location_id?: string | null;
          location_id?: string;
          protected_label?: string | null;
          reference_latitude?: number | null;
          reference_longitude?: number | null;
          sensitive_identifier?: string | null;
          unreviewed_sensitive_text?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      media_creator_attributions: {
        Row: {
          media_asset_id: string;
          participant_id: string;
          recorded_at: string;
          source_kind: string;
          source_legacy_owner_id: string;
        };
        Insert: {
          media_asset_id: string;
          participant_id: string;
          recorded_at?: string;
          source_kind: string;
          source_legacy_owner_id: string;
        };
        Update: {
          media_asset_id?: string;
          participant_id?: string;
          recorded_at?: string;
          source_kind?: string;
          source_legacy_owner_id?: string;
        };
        Relationships: [];
      };
      m6_approval_insert_gate: {
        Row: {
          audit_used: boolean;
          backend: number;
          expected_audit: Json;
          expected_registration: Json;
          registration_used: boolean;
          transaction_id: unknown;
        };
        Insert: {
          audit_used?: boolean;
          backend: number;
          expected_audit: Json;
          expected_registration: Json;
          registration_used?: boolean;
          transaction_id: unknown;
        };
        Update: {
          audit_used?: boolean;
          backend?: number;
          expected_audit?: Json;
          expected_registration?: Json;
          registration_used?: boolean;
          transaction_id?: unknown;
        };
        Relationships: [];
      };
      m6_selected_seal_receipts: {
        Row: {
          approval_revision: number;
          byte_evidence: Json;
          operation_id: string;
          readiness_id: string;
          sealed_at: string;
          source_snapshot: Json;
          survey_id: string;
        };
        Insert: {
          approval_revision: number;
          byte_evidence: Json;
          operation_id: string;
          readiness_id: string;
          sealed_at: string;
          source_snapshot: Json;
          survey_id: string;
        };
        Update: {
          approval_revision?: number;
          byte_evidence?: Json;
          operation_id?: string;
          readiness_id?: string;
          sealed_at?: string;
          source_snapshot?: Json;
          survey_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "m6_selected_seal_receipts_readiness_id_fkey";
            columns: ["readiness_id"];
            isOneToOne: false;
            referencedRelation: "cutover_readiness_artifacts";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "m6_selected_seal_receipts_survey_id_approval_revision_fkey";
            columns: ["survey_id", "approval_revision"];
            isOneToOne: true;
            referencedRelation: "media_cutover_target_registrations";
            referencedColumns: ["survey_id", "revision"];
          },
        ];
      };
      m6_transition_gate: {
        Row: {
          backend: number;
          consumed: boolean;
          marker: Json | null;
          new_row: Json | null;
          old_row: Json | null;
          stage: string;
          survey_id: string;
          transaction_id: unknown;
        };
        Insert: {
          backend: number;
          consumed?: boolean;
          marker?: Json | null;
          new_row?: Json | null;
          old_row?: Json | null;
          stage: string;
          survey_id: string;
          transaction_id: unknown;
        };
        Update: {
          backend?: number;
          consumed?: boolean;
          marker?: Json | null;
          new_row?: Json | null;
          old_row?: Json | null;
          stage?: string;
          survey_id?: string;
          transaction_id?: unknown;
        };
        Relationships: [];
      };
      media_cutover_approval_audits: {
        Row: {
          action: string;
          actor_auth_subject: string;
          actor_binding_epoch: number;
          actor_binding_id: string;
          actor_participant_id: string;
          approved_at: string;
          approved_scope: Json;
          id: string;
          operation_id: string;
          program_authority_audit_reference: string;
          revision: number;
          scope_digest_sha256: string;
          site_authority_audit_reference: string;
          survey_id: string;
        };
        Insert: {
          action: string;
          actor_auth_subject: string;
          actor_binding_epoch: number;
          actor_binding_id: string;
          actor_participant_id: string;
          approved_at: string;
          approved_scope: Json;
          id: string;
          operation_id: string;
          program_authority_audit_reference: string;
          revision: number;
          scope_digest_sha256: string;
          site_authority_audit_reference: string;
          survey_id: string;
        };
        Update: {
          action?: string;
          actor_auth_subject?: string;
          actor_binding_epoch?: number;
          actor_binding_id?: string;
          actor_participant_id?: string;
          approved_at?: string;
          approved_scope?: Json;
          id?: string;
          operation_id?: string;
          program_authority_audit_reference?: string;
          revision?: number;
          scope_digest_sha256?: string;
          site_authority_audit_reference?: string;
          survey_id?: string;
        };
        Relationships: [];
      };
      media_cutover_target_registrations: {
        Row: {
          actor_auth_subject: string;
          actor_binding_epoch: number;
          actor_binding_id: string;
          actor_participant_id: string;
          approval_audit_reference: string;
          approved_at: string;
          intended_manifest_revision: number;
          intended_program_id: string;
          manifest_digest_sha256: string;
          manifest_format_version: number;
          operation_id: string;
          program_authority_audit_reference: string;
          registered_at: string;
          revision: number;
          scope_digest_sha256: string;
          site_authority_audit_reference: string;
          site_id: string;
          source_authz_version: number;
          source_survey_updated_at: string;
          survey_id: string;
        };
        Insert: {
          actor_auth_subject: string;
          actor_binding_epoch: number;
          actor_binding_id: string;
          actor_participant_id: string;
          approval_audit_reference: string;
          approved_at: string;
          intended_manifest_revision: number;
          intended_program_id: string;
          manifest_digest_sha256: string;
          manifest_format_version: number;
          operation_id: string;
          program_authority_audit_reference: string;
          registered_at?: string;
          revision: number;
          scope_digest_sha256: string;
          site_authority_audit_reference: string;
          site_id: string;
          source_authz_version: number;
          source_survey_updated_at: string;
          survey_id: string;
        };
        Update: {
          actor_auth_subject?: string;
          actor_binding_epoch?: number;
          actor_binding_id?: string;
          actor_participant_id?: string;
          approval_audit_reference?: string;
          approved_at?: string;
          intended_manifest_revision?: number;
          intended_program_id?: string;
          manifest_digest_sha256?: string;
          manifest_format_version?: number;
          operation_id?: string;
          program_authority_audit_reference?: string;
          registered_at?: string;
          revision?: number;
          scope_digest_sha256?: string;
          site_authority_audit_reference?: string;
          site_id?: string;
          source_authz_version?: number;
          source_survey_updated_at?: string;
          survey_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "media_target_registration_approval_audit_fk";
            columns: [
              "approval_audit_reference",
              "survey_id",
              "revision",
              "operation_id",
              "scope_digest_sha256",
            ];
            isOneToOne: false;
            referencedRelation: "media_cutover_approval_audits";
            referencedColumns: [
              "id",
              "survey_id",
              "revision",
              "operation_id",
              "scope_digest_sha256",
            ];
          },
        ];
      };
      observation_survey_change_gate: {
        Row: {
          actor_id: string;
          new_survey_id: string;
          observation_id: string;
          old_survey_id: string;
          reason: string;
          request_id: string;
        };
        Insert: {
          actor_id: string;
          new_survey_id: string;
          observation_id: string;
          old_survey_id: string;
          reason: string;
          request_id: string;
        };
        Update: {
          actor_id?: string;
          new_survey_id?: string;
          observation_id?: string;
          old_survey_id?: string;
          reason?: string;
          request_id?: string;
        };
        Relationships: [];
      };
      official_survey_create_gate: {
        Row: {
          air_temperature_c: number | null;
          auth_subject: string;
          creator_participant_id: string;
          location_id: string | null;
          notes: string | null;
          operation_id: string;
          program_id: string;
          site_id: string;
          started_at: string;
          survey_id: string;
          time_zone: string;
          weather: string | null;
        };
        Insert: {
          air_temperature_c?: number | null;
          auth_subject: string;
          creator_participant_id: string;
          location_id?: string | null;
          notes?: string | null;
          operation_id: string;
          program_id: string;
          site_id: string;
          started_at: string;
          survey_id: string;
          time_zone: string;
          weather?: string | null;
        };
        Update: {
          air_temperature_c?: number | null;
          auth_subject?: string;
          creator_participant_id?: string;
          location_id?: string | null;
          notes?: string | null;
          operation_id?: string;
          program_id?: string;
          site_id?: string;
          started_at?: string;
          survey_id?: string;
          time_zone?: string;
          weather?: string | null;
        };
        Relationships: [];
      };
      official_survey_create_operations: {
        Row: {
          created_at: string;
          creator_participant_id: string;
          effective_air_temperature_c: number | null;
          effective_notes: string | null;
          effective_started_at: string;
          effective_time_zone: string;
          effective_weather: string | null;
          location_id: string | null;
          operation_id: string;
          operation_kind: string;
          program_id: string;
          requested_start_mode: Database["private"]["Enums"]["official_survey_start_mode"];
          requested_started_at: string | null;
          site_id: string;
          survey_id: string;
        };
        Insert: {
          created_at?: string;
          creator_participant_id: string;
          effective_air_temperature_c?: number | null;
          effective_notes?: string | null;
          effective_started_at: string;
          effective_time_zone: string;
          effective_weather?: string | null;
          location_id?: string | null;
          operation_id: string;
          operation_kind?: string;
          program_id: string;
          requested_start_mode: Database["private"]["Enums"]["official_survey_start_mode"];
          requested_started_at?: string | null;
          site_id: string;
          survey_id: string;
        };
        Update: {
          created_at?: string;
          creator_participant_id?: string;
          effective_air_temperature_c?: number | null;
          effective_notes?: string | null;
          effective_started_at?: string;
          effective_time_zone?: string;
          effective_weather?: string | null;
          location_id?: string | null;
          operation_id?: string;
          operation_kind?: string;
          program_id?: string;
          requested_start_mode?: Database["private"]["Enums"]["official_survey_start_mode"];
          requested_started_at?: string | null;
          site_id?: string;
          survey_id?: string;
        };
        Relationships: [];
      };
      protected_media_object_keys: {
        Row: {
          id: string;
          protected_media_object_id: string;
          registered_at: string;
          storage_bucket: string;
          storage_path: string;
        };
        Insert: {
          id?: string;
          protected_media_object_id: string;
          registered_at?: string;
          storage_bucket: string;
          storage_path: string;
        };
        Update: {
          id?: string;
          protected_media_object_id?: string;
          registered_at?: string;
          storage_bucket?: string;
          storage_path?: string;
        };
        Relationships: [
          {
            foreignKeyName: "protected_media_object_keys_protected_media_object_id_fkey";
            columns: ["protected_media_object_id"];
            isOneToOne: false;
            referencedRelation: "protected_media_objects";
            referencedColumns: ["id"];
          },
        ];
      };
      protected_media_objects: {
        Row: {
          derivative_kind: Database["public"]["Enums"]["media_derivative_kind"] | null;
          id: string;
          media_asset_id: string;
          object_class: string;
          profile_version: number | null;
          registered_at: string;
        };
        Insert: {
          derivative_kind?: Database["public"]["Enums"]["media_derivative_kind"] | null;
          id?: string;
          media_asset_id: string;
          object_class: string;
          profile_version?: number | null;
          registered_at?: string;
        };
        Update: {
          derivative_kind?: Database["public"]["Enums"]["media_derivative_kind"] | null;
          id?: string;
          media_asset_id?: string;
          object_class?: string;
          profile_version?: number | null;
          registered_at?: string;
        };
        Relationships: [];
      };
      site_sensitive_details: {
        Row: {
          created_at: string;
          internal_notes: string | null;
          legacy_description: string | null;
          legacy_habitat_types: string[] | null;
          legacy_name: string | null;
          protected_label: string | null;
          reference_latitude: number | null;
          reference_longitude: number | null;
          sensitive_identifier: string | null;
          site_id: string;
          unreviewed_sensitive_text: string | null;
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          internal_notes?: string | null;
          legacy_description?: string | null;
          legacy_habitat_types?: string[] | null;
          legacy_name?: string | null;
          protected_label?: string | null;
          reference_latitude?: number | null;
          reference_longitude?: number | null;
          sensitive_identifier?: string | null;
          site_id: string;
          unreviewed_sensitive_text?: string | null;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          internal_notes?: string | null;
          legacy_description?: string | null;
          legacy_habitat_types?: string[] | null;
          legacy_name?: string | null;
          protected_label?: string | null;
          reference_latitude?: number | null;
          reference_longitude?: number | null;
          sensitive_identifier?: string | null;
          site_id?: string;
          unreviewed_sensitive_text?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      survey_area_location_links: {
        Row: {
          area_id: string;
          location_id: string;
          relation: string;
          site_id: string;
          source_ref: string | null;
        };
        Insert: {
          area_id: string;
          location_id: string;
          relation: string;
          site_id: string;
          source_ref?: string | null;
        };
        Update: {
          area_id?: string;
          location_id?: string;
          relation?: string;
          site_id?: string;
          source_ref?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "survey_area_location_links_area_id_site_id_fkey";
            columns: ["area_id", "site_id"];
            isOneToOne: false;
            referencedRelation: "survey_areas";
            referencedColumns: ["id", "site_id"];
          },
        ];
      };
      survey_area_scheme_versions: {
        Row: {
          change_reason: string | null;
          edition_label: string;
          effective_from: string | null;
          id: string;
          published_at: string | null;
          published_by: string | null;
          retired_at: string | null;
          retired_by: string | null;
          retired_reason: string | null;
          revision_no: number;
          scheme_id: string;
          source_ref: string | null;
          state: string;
        };
        Insert: {
          change_reason?: string | null;
          edition_label: string;
          effective_from?: string | null;
          id?: string;
          published_at?: string | null;
          published_by?: string | null;
          retired_at?: string | null;
          retired_by?: string | null;
          retired_reason?: string | null;
          revision_no: number;
          scheme_id: string;
          source_ref?: string | null;
          state?: string;
        };
        Update: {
          change_reason?: string | null;
          edition_label?: string;
          effective_from?: string | null;
          id?: string;
          published_at?: string | null;
          published_by?: string | null;
          retired_at?: string | null;
          retired_by?: string | null;
          retired_reason?: string | null;
          revision_no?: number;
          scheme_id?: string;
          source_ref?: string | null;
          state?: string;
        };
        Relationships: [
          {
            foreignKeyName: "survey_area_scheme_versions_scheme_id_fkey";
            columns: ["scheme_id"];
            isOneToOne: false;
            referencedRelation: "survey_area_schemes";
            referencedColumns: ["id"];
          },
        ];
      };
      survey_area_schemes: {
        Row: {
          archived_at: string | null;
          created_at: string;
          creator_participant_id: string;
          id: string;
          name: string;
          program_id: string;
          site_id: string;
        };
        Insert: {
          archived_at?: string | null;
          created_at?: string;
          creator_participant_id: string;
          id?: string;
          name: string;
          program_id: string;
          site_id: string;
        };
        Update: {
          archived_at?: string | null;
          created_at?: string;
          creator_participant_id?: string;
          id?: string;
          name?: string;
          program_id?: string;
          site_id?: string;
        };
        Relationships: [];
      };
      survey_areas: {
        Row: {
          area_type: string;
          code: string;
          display_order: number;
          id: string;
          label: string;
          scheme_version_id: string;
          site_id: string;
        };
        Insert: {
          area_type: string;
          code: string;
          display_order: number;
          id?: string;
          label: string;
          scheme_version_id: string;
          site_id: string;
        };
        Update: {
          area_type?: string;
          code?: string;
          display_order?: number;
          id?: string;
          label?: string;
          scheme_version_id?: string;
          site_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "survey_areas_scheme_version_id_fkey";
            columns: ["scheme_version_id"];
            isOneToOne: false;
            referencedRelation: "survey_area_scheme_versions";
            referencedColumns: ["id"];
          },
        ];
      };
      survey_time_review_key: {
        Row: {
          secret: string;
          singleton: boolean;
        };
        Insert: {
          secret: string;
          singleton?: boolean;
        };
        Update: {
          secret?: string;
          singleton?: boolean;
        };
        Relationships: [];
      };
      v1_archive_transition_gate: {
        Row: {
          actor_id: string;
          archive: boolean;
          entity_kind: string;
          new_archived_at: string | null;
          old_archived_at: string | null;
          request_id: string;
          target_id: string;
          transaction_id: unknown;
        };
        Insert: {
          actor_id: string;
          archive: boolean;
          entity_kind: string;
          new_archived_at?: string | null;
          old_archived_at?: string | null;
          request_id: string;
          target_id: string;
          transaction_id?: unknown;
        };
        Update: {
          actor_id?: string;
          archive?: boolean;
          entity_kind?: string;
          new_archived_at?: string | null;
          old_archived_at?: string | null;
          request_id?: string;
          target_id?: string;
          transaction_id?: unknown;
        };
        Relationships: [];
      };
      v1_survey_time_transition_gate: {
        Row: {
          actor_id: string;
          new_ended_at: string;
          new_started_at: string;
          old_ended_at: string;
          old_started_at: string;
          request_id: string;
          survey_id: string;
          transaction_id: unknown;
        };
        Insert: {
          actor_id: string;
          new_ended_at: string;
          new_started_at: string;
          old_ended_at: string;
          old_started_at: string;
          request_id: string;
          survey_id: string;
          transaction_id?: unknown;
        };
        Update: {
          actor_id?: string;
          new_ended_at?: string;
          new_started_at?: string;
          old_ended_at?: string;
          old_started_at?: string;
          request_id?: string;
          survey_id?: string;
          transaction_id?: unknown;
        };
        Relationships: [];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      assert_identity_foundation: {
        Args: { p_require_administrator: boolean };
        Returns: undefined;
      };
      assert_location_in_site: {
        Args: { p_location_id: string; p_site_id: string };
        Returns: undefined;
      };
      backfill_identity_foundation: {
        Args: { p_require_administrator: boolean };
        Returns: undefined;
      };
      bootstrap_global_administrator: {
        Args: { p_participant_id: string; p_reason: string };
        Returns: string;
      };
      can_access_legacy_media_asset: {
        Args: { p_media_asset_id: string };
        Returns: boolean;
      };
      can_manage_survey: { Args: { p_survey_id: string }; Returns: boolean };
      can_read_media_creator_self_v2: {
        Args: { p_media_asset_id: string };
        Returns: boolean;
      };
      can_read_place_change_event: {
        Args: { p_event_id: string };
        Returns: boolean;
      };
      can_read_place_change_event_direct: {
        Args: { p_event_id: string };
        Returns: boolean;
      };
      can_read_session_viewer_safe: {
        Args: { p_survey_id: string };
        Returns: boolean;
      };
      can_read_survey: { Args: { p_survey_id: string }; Returns: boolean };
      can_read_survey_direct: {
        Args: { p_survey_id: string };
        Returns: boolean;
      };
      can_read_time_change_event: {
        Args: { p_event_id: string };
        Returns: boolean;
      };
      can_read_time_change_event_direct: {
        Args: { p_event_id: string };
        Returns: boolean;
      };
      can_write_legacy_media_for_observation: {
        Args: { p_observation_id: string };
        Returns: boolean;
      };
      can_write_survey_data: { Args: { p_survey_id: string }; Returns: boolean };
      change_v1_archive_state: {
        Args: {
          p_archive: boolean;
          p_entity_kind: string;
          p_reason: string;
          p_request_id: string;
          p_target_id: string;
        };
        Returns: string;
      };
      current_identity: {
        Args: never;
        Returns: {
          auth_kind: Database["public"]["Enums"]["participant_auth_kind"];
          binding_epoch: number;
          binding_id: string;
          current_kind: Database["public"]["Enums"]["participant_kind"];
          origin_kind: Database["public"]["Enums"]["participant_kind"];
          participant_id: string;
        }[];
      };
      current_is_global_administrator: { Args: never; Returns: boolean };
      current_is_legacy_owner: {
        Args: { p_owner_id: string };
        Returns: boolean;
      };
      has_active_site_role: {
        Args: { p_participant_id: string; p_site_id: string };
        Returns: boolean;
      };
      has_active_site_role_at: {
        Args: { p_at: string; p_participant_id: string; p_site_id: string };
        Returns: boolean;
      };
      has_session_membership: {
        Args: { p_require_contributor: boolean; p_survey_id: string };
        Returns: boolean;
      };
      insert_security_audit: {
        Args: {
          p_action: Database["public"]["Enums"]["security_audit_action"];
          p_actor_auth_subject: string;
          p_actor_binding_epoch: number;
          p_actor_binding_id: string;
          p_actor_kind: Database["public"]["Enums"]["security_audit_actor_kind"];
          p_actor_participant_id: string;
          p_correlation_id: string;
          p_reason: string;
          p_target_id: string;
          p_target_type: Database["public"]["Enums"]["security_audit_target_type"];
        };
        Returns: string;
      };
      inspect_m6_approval_actor_target: {
        Args: {
          p_binding: string;
          p_context: string;
          p_epoch: number;
          p_installation: string;
          p_participant: string;
          p_program: string;
          p_site: string;
          p_site_role_generation: number;
          p_source_updated_at: string;
          p_subject: string;
          p_survey: string;
          p_verified_auth_expires_at: string;
        };
        Returns: boolean;
      };
      inspect_media_cutover_manifest_reference: {
        Args: { p_approval_revision: number; p_survey_id: string };
        Returns: {
          matched_artifact_id: string | null;
          reference_status: string;
        }[];
      };
      is_active_program_leader: {
        Args: { p_participant_id: string; p_program_id: string };
        Returns: boolean;
      };
      is_active_program_leader_at: {
        Args: { p_at: string; p_participant_id: string; p_program_id: string };
        Returns: boolean;
      };
      is_active_site_steward: {
        Args: { p_participant_id: string; p_site_id: string };
        Returns: boolean;
      };
      is_current_participant: {
        Args: { p_participant_id: string };
        Returns: boolean;
      };
      is_effective_program_leader_at: {
        Args: { p_at: string; p_participant_id: string; p_program_id: string };
        Returns: boolean;
      };
      lock_draft_survey_area_versions: {
        Args: { p_version_ids: string[] };
        Returns: undefined;
      };
      lock_global_administrator_set: { Args: never; Returns: undefined };
      lock_official_end_scope: {
        Args: { p_survey_id: string };
        Returns: {
          binding_epoch: number;
          binding_id: string;
          participant_id: string;
          survey: Database["public"]["Tables"]["surveys"]["Row"];
        }[];
      };
      lock_site_authority_scope: {
        Args: { p_site_id: string };
        Returns: Database["public"]["Tables"]["sites"]["Row"];
        SetofOptions: {
          from: "*";
          to: "sites";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      lock_survey_scope: {
        Args: { p_survey_id: string };
        Returns: Database["public"]["Tables"]["surveys"]["Row"];
        SetofOptions: {
          from: "*";
          to: "surveys";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      lock_v1_survey_time_scope: {
        Args: { p_survey_id: string };
        Returns: Database["public"]["Tables"]["surveys"]["Row"];
        SetofOptions: {
          from: "*";
          to: "surveys";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      m6_approval_caller_is_safe: { Args: never; Returns: boolean };
      observation_survey_gate_matches: {
        Args: {
          p_new_survey_id: string;
          p_observation_id: string;
          p_old_survey_id: string;
        };
        Returns: boolean;
      };
      participant_is_admin_eligible: {
        Args: { p_participant_id: string };
        Returns: boolean;
      };
      participant_is_program_leader_eligible: {
        Args: { p_participant_id: string };
        Returns: boolean;
      };
      participant_is_site_role_eligible: {
        Args: { p_participant_id: string };
        Returns: boolean;
      };
      cutover_selected_survey: {
        Args: {
          p_intent: Json;
          p_manifest: Json;
          p_operation: string;
          p_records: Json;
        };
        Returns: string;
      };
      m6_live_science: { Args: { p_survey: string }; Returns: Json };
      m6_records_equal: { Args: { a: Json; b: Json }; Returns: boolean };
      m6_selected_barrier_active: { Args: never; Returns: boolean };
      m7_gate_matches: {
        Args: { p_new: unknown; p_old: unknown };
        Returns: boolean;
      };
      prepare_selected_survey_transition: {
        Args: {
          p_intent: Json;
          p_manifest: Json;
          p_operation: string;
          p_records: Json;
          p_stage: string;
        };
        Returns: undefined;
      };
      seal_selected_survey: {
        Args: {
          p_evidence: Json;
          p_intent: Json;
          p_manifest: Json;
          p_operation: string;
          p_records: Json;
        };
        Returns: string;
      };
      register_m6_survey_approval: {
        Args: { p_intent: Json; p_manifest: Json };
        Returns: Json;
      };
      require_session_management_program: {
        Args: { p_at: string; p_program_id: string };
        Returns: string;
      };
      require_session_management_survey: {
        Args: { p_at: string; p_survey_id: string };
        Returns: Database["public"]["Tables"]["surveys"]["Row"];
        SetofOptions: {
          from: "*";
          to: "surveys";
          isOneToOne: true;
          isSetofReturn: false;
        };
      };
      safe_location_json: {
        Args: { p_location: Database["public"]["Tables"]["locations"]["Row"] };
        Returns: Json;
      };
      safe_site_json: {
        Args: { p_site: Database["public"]["Tables"]["sites"]["Row"] };
        Returns: Json;
      };
      session_lifecycle_provenance_safe_json: {
        Args: { p_survey: Database["public"]["Tables"]["surveys"]["Row"] };
        Returns: Json;
      };
      session_management_actor: { Args: never; Returns: string };
      session_management_participant_code: {
        Args: { p_code: string };
        Returns: string;
      };
      session_management_place_json: {
        Args: { p_location_id: string; p_site_id: string };
        Returns: Json;
      };
      session_management_roster_entry_json: {
        Args: {
          p_at: string;
          p_membership: Database["public"]["Tables"]["session_memberships"]["Row"];
        };
        Returns: Json;
      };
      session_management_summary_json: {
        Args: { p_survey: Database["public"]["Tables"]["surveys"]["Row"] };
        Returns: Json;
      };
      session_place_field_json: {
        Args: { p_site: Database["public"]["Tables"]["sites"]["Row"] };
        Returns: Json;
      };
      session_place_location_json: {
        Args: {
          p_location: Database["public"]["Tables"]["locations"]["Row"];
          p_selectable: boolean;
          p_site_version: number;
        };
        Returns: Json;
      };
      session_place_payload: {
        Args: { p_entry: boolean; p_survey_id: string };
        Returns: Json;
      };
      survey_correction_history_safe_json: {
        Args: { p_observation_id: string; p_survey_id: string };
        Returns: Json;
      };
      v1_survey_time_review_state: {
        Args: {
          p_ended_at: string;
          p_request_id: string;
          p_started_at: string;
          p_survey: Database["public"]["Tables"]["surveys"]["Row"];
        };
        Returns: {
          outside_observation_count: number;
          review_receipt: string;
        }[];
      };
      validate_v1_survey_time_proposal: {
        Args: {
          p_ended_at: string;
          p_started_at: string;
          p_survey: Database["public"]["Tables"]["surveys"]["Row"];
        };
        Returns: undefined;
      };
      viewer_history_json: {
        Args: { p_observation_id: string; p_survey_id: string };
        Returns: Json;
      };
      viewer_observation_json: {
        Args: {
          p_observation: Database["public"]["Tables"]["observations"]["Row"];
          p_site_id: string;
        };
        Returns: Json;
      };
      viewer_place_json: {
        Args: { p_location_id: string; p_site_id: string };
        Returns: Json;
      };
      viewer_session_json: {
        Args: { p_survey: Database["public"]["Tables"]["surveys"]["Row"] };
        Returns: Json;
      };
    };
    Enums: {
      official_survey_start_mode: "server_time" | "explicit";
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
  public: {
    Tables: {
      audit_events: {
        Row: {
          action: Database["public"]["Enums"]["security_audit_action"];
          actor_auth_subject: string | null;
          actor_binding_epoch: number | null;
          actor_binding_id: string | null;
          actor_kind: Database["public"]["Enums"]["security_audit_actor_kind"];
          actor_participant_id: string | null;
          correlation_id: string;
          id: string;
          occurred_at: string;
          reason: string;
          target_id: string;
          target_type: Database["public"]["Enums"]["security_audit_target_type"];
        };
        Insert: {
          action: Database["public"]["Enums"]["security_audit_action"];
          actor_auth_subject?: string | null;
          actor_binding_epoch?: number | null;
          actor_binding_id?: string | null;
          actor_kind: Database["public"]["Enums"]["security_audit_actor_kind"];
          actor_participant_id?: string | null;
          correlation_id: string;
          id?: string;
          occurred_at?: string;
          reason: string;
          target_id: string;
          target_type: Database["public"]["Enums"]["security_audit_target_type"];
        };
        Update: {
          action?: Database["public"]["Enums"]["security_audit_action"];
          actor_auth_subject?: string | null;
          actor_binding_epoch?: number | null;
          actor_binding_id?: string | null;
          actor_kind?: Database["public"]["Enums"]["security_audit_actor_kind"];
          actor_participant_id?: string | null;
          correlation_id?: string;
          id?: string;
          occurred_at?: string;
          reason?: string;
          target_id?: string;
          target_type?: Database["public"]["Enums"]["security_audit_target_type"];
        };
        Relationships: [
          {
            foreignKeyName: "audit_events_actor_binding_id_fkey";
            columns: ["actor_binding_id"];
            isOneToOne: false;
            referencedRelation: "participant_auth_bindings";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "audit_events_actor_participant_id_fkey";
            columns: ["actor_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
        ];
      };
      device_installations: {
        Row: {
          auth_context_id: string;
          auth_kind: Database["public"]["Enums"]["participant_auth_kind"];
          binding_epoch: number;
          binding_id: string;
          created_at: string;
          id: string;
          installation_id: string;
          last_activity_at: string;
          participant_id: string;
          replacement_id: string | null;
          retired_at: string | null;
          revoked_at: string | null;
          state: Database["public"]["Enums"]["device_installation_state"];
        };
        Insert: {
          auth_context_id?: string;
          auth_kind: Database["public"]["Enums"]["participant_auth_kind"];
          binding_epoch: number;
          binding_id: string;
          created_at?: string;
          id?: string;
          installation_id: string;
          last_activity_at?: string;
          participant_id: string;
          replacement_id?: string | null;
          retired_at?: string | null;
          revoked_at?: string | null;
          state?: Database["public"]["Enums"]["device_installation_state"];
        };
        Update: {
          auth_context_id?: string;
          auth_kind?: Database["public"]["Enums"]["participant_auth_kind"];
          binding_epoch?: number;
          binding_id?: string;
          created_at?: string;
          id?: string;
          installation_id?: string;
          last_activity_at?: string;
          participant_id?: string;
          replacement_id?: string | null;
          retired_at?: string | null;
          revoked_at?: string | null;
          state?: Database["public"]["Enums"]["device_installation_state"];
        };
        Relationships: [
          {
            foreignKeyName: "device_installations_binding_id_fkey";
            columns: ["binding_id"];
            isOneToOne: false;
            referencedRelation: "participant_auth_bindings";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "device_installations_participant_id_fkey";
            columns: ["participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "device_installations_replacement_id_fkey";
            columns: ["replacement_id"];
            isOneToOne: false;
            referencedRelation: "device_installations";
            referencedColumns: ["id"];
          },
        ];
      };
      global_administrators: {
        Row: {
          grant_reason: string;
          granted_at: string;
          granted_by_participant_id: string | null;
          id: string;
          participant_id: string;
          revoke_reason: string | null;
          revoked_at: string | null;
          revoked_by_participant_id: string | null;
        };
        Insert: {
          grant_reason: string;
          granted_at?: string;
          granted_by_participant_id?: string | null;
          id?: string;
          participant_id: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
          revoked_by_participant_id?: string | null;
        };
        Update: {
          grant_reason?: string;
          granted_at?: string;
          granted_by_participant_id?: string | null;
          id?: string;
          participant_id?: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
          revoked_by_participant_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "global_administrators_granted_by_participant_id_fkey";
            columns: ["granted_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "global_administrators_participant_id_fkey";
            columns: ["participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "global_administrators_revoked_by_participant_id_fkey";
            columns: ["revoked_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
        ];
      };
      locations: {
        Row: {
          archived_at: string | null;
          code: string | null;
          created_at: string;
          geometry_note: string | null;
          id: string;
          location_type: Database["public"]["Enums"]["location_type"];
          name: string;
          parent_location_id: string | null;
          reference_latitude: number | null;
          reference_longitude: number | null;
          site_id: string;
          updated_at: string;
        };
        Insert: {
          archived_at?: string | null;
          code?: string | null;
          created_at?: string;
          geometry_note?: string | null;
          id?: string;
          location_type?: Database["public"]["Enums"]["location_type"];
          name: string;
          parent_location_id?: string | null;
          reference_latitude?: number | null;
          reference_longitude?: number | null;
          site_id: string;
          updated_at?: string;
        };
        Update: {
          archived_at?: string | null;
          code?: string | null;
          created_at?: string;
          geometry_note?: string | null;
          id?: string;
          location_type?: Database["public"]["Enums"]["location_type"];
          name?: string;
          parent_location_id?: string | null;
          reference_latitude?: number | null;
          reference_longitude?: number | null;
          site_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "locations_parent_location_id_fkey";
            columns: ["parent_location_id"];
            isOneToOne: false;
            referencedRelation: "locations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "locations_site_id_fkey";
            columns: ["site_id"];
            isOneToOne: false;
            referencedRelation: "sites";
            referencedColumns: ["id"];
          },
        ];
      };
      media_assets: {
        Row: {
          archived_at: string | null;
          captured_at: string | null;
          captured_at_source: Database["public"]["Enums"]["capture_time_source"] | null;
          checksum_sha256: string | null;
          client_sync_id: string;
          created_at: string;
          display_order: number;
          duration_ms: number | null;
          evidence_kind: string | null;
          file_size_bytes: number;
          height: number | null;
          id: string;
          is_cover: boolean;
          media_role: Database["public"]["Enums"]["media_role"];
          media_type: Database["public"]["Enums"]["media_type"];
          mime_type: string;
          observation_id: string | null;
          original_filename: string | null;
          owner_id: string;
          source_media_asset_id: string | null;
          storage_bucket: string;
          storage_path: string;
          updated_at: string;
          upload_status: Database["public"]["Enums"]["upload_status"];
          uploaded_at: string | null;
          width: number | null;
        };
        Insert: {
          archived_at?: string | null;
          captured_at?: string | null;
          captured_at_source?: Database["public"]["Enums"]["capture_time_source"] | null;
          checksum_sha256?: string | null;
          client_sync_id: string;
          created_at?: string;
          display_order?: number;
          duration_ms?: number | null;
          evidence_kind?: string | null;
          file_size_bytes: number;
          height?: number | null;
          id?: string;
          is_cover?: boolean;
          media_role?: Database["public"]["Enums"]["media_role"];
          media_type: Database["public"]["Enums"]["media_type"];
          mime_type: string;
          observation_id?: string | null;
          original_filename?: string | null;
          owner_id?: string;
          source_media_asset_id?: string | null;
          storage_bucket?: string;
          storage_path: string;
          updated_at?: string;
          upload_status?: Database["public"]["Enums"]["upload_status"];
          uploaded_at?: string | null;
          width?: number | null;
        };
        Update: {
          archived_at?: string | null;
          captured_at?: string | null;
          captured_at_source?: Database["public"]["Enums"]["capture_time_source"] | null;
          checksum_sha256?: string | null;
          client_sync_id?: string;
          created_at?: string;
          display_order?: number;
          duration_ms?: number | null;
          evidence_kind?: string | null;
          file_size_bytes?: number;
          height?: number | null;
          id?: string;
          is_cover?: boolean;
          media_role?: Database["public"]["Enums"]["media_role"];
          media_type?: Database["public"]["Enums"]["media_type"];
          mime_type?: string;
          observation_id?: string | null;
          original_filename?: string | null;
          owner_id?: string;
          source_media_asset_id?: string | null;
          storage_bucket?: string;
          storage_path?: string;
          updated_at?: string;
          upload_status?: Database["public"]["Enums"]["upload_status"];
          uploaded_at?: string | null;
          width?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "media_assets_observation_id_fkey";
            columns: ["observation_id"];
            isOneToOne: false;
            referencedRelation: "observations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "media_assets_owner_id_fkey";
            columns: ["owner_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "media_assets_source_media_asset_id_fkey";
            columns: ["source_media_asset_id"];
            isOneToOne: false;
            referencedRelation: "media_assets";
            referencedColumns: ["id"];
          },
        ];
      };
      media_derivatives: {
        Row: {
          byte_size: number;
          generated_at: string;
          height: number;
          kind: Database["public"]["Enums"]["media_derivative_kind"];
          media_asset_id: string;
          mime_type: string;
          profile_version: number;
          source_time_ms: number | null;
          storage_path: string;
          width: number;
        };
        Insert: {
          byte_size: number;
          generated_at?: string;
          height: number;
          kind: Database["public"]["Enums"]["media_derivative_kind"];
          media_asset_id: string;
          mime_type: string;
          profile_version: number;
          source_time_ms?: number | null;
          storage_path: string;
          width: number;
        };
        Update: {
          byte_size?: number;
          generated_at?: string;
          height?: number;
          kind?: Database["public"]["Enums"]["media_derivative_kind"];
          media_asset_id?: string;
          mime_type?: string;
          profile_version?: number;
          source_time_ms?: number | null;
          storage_path?: string;
          width?: number;
        };
        Relationships: [
          {
            foreignKeyName: "media_derivatives_media_asset_id_fkey";
            columns: ["media_asset_id"];
            isOneToOne: false;
            referencedRelation: "media_assets";
            referencedColumns: ["id"];
          },
        ];
      };
      media_metadata_extractions: {
        Row: {
          checksum_sha256: string | null;
          created_at: string;
          datetime_original_raw: string | null;
          exif_height: number | null;
          exif_width: number | null;
          extracted_at: string;
          extractor: string;
          extractor_version: string;
          f_number: number | null;
          file_last_modified: string | null;
          filename_datetime_raw: string | null;
          filename_pattern: string | null;
          filename_time_basis: string | null;
          focal_length_mm: number | null;
          gps_altitude_m: number | null;
          gps_img_direction: number | null;
          gps_latitude: number | null;
          gps_longitude: number | null;
          id: string;
          make: string | null;
          media_asset_id: string;
          model: string | null;
          offset_time_original_raw: string | null;
          orientation: number | null;
          owner_id: string;
          raw_tags: Json;
          subsec_time_original_raw: string | null;
        };
        Insert: {
          checksum_sha256?: string | null;
          created_at?: string;
          datetime_original_raw?: string | null;
          exif_height?: number | null;
          exif_width?: number | null;
          extracted_at?: string;
          extractor: string;
          extractor_version: string;
          f_number?: number | null;
          file_last_modified?: string | null;
          filename_datetime_raw?: string | null;
          filename_pattern?: string | null;
          filename_time_basis?: string | null;
          focal_length_mm?: number | null;
          gps_altitude_m?: number | null;
          gps_img_direction?: number | null;
          gps_latitude?: number | null;
          gps_longitude?: number | null;
          id?: string;
          make?: string | null;
          media_asset_id: string;
          model?: string | null;
          offset_time_original_raw?: string | null;
          orientation?: number | null;
          owner_id?: string;
          raw_tags?: Json;
          subsec_time_original_raw?: string | null;
        };
        Update: {
          checksum_sha256?: string | null;
          created_at?: string;
          datetime_original_raw?: string | null;
          exif_height?: number | null;
          exif_width?: number | null;
          extracted_at?: string;
          extractor?: string;
          extractor_version?: string;
          f_number?: number | null;
          file_last_modified?: string | null;
          filename_datetime_raw?: string | null;
          filename_pattern?: string | null;
          filename_time_basis?: string | null;
          focal_length_mm?: number | null;
          gps_altitude_m?: number | null;
          gps_img_direction?: number | null;
          gps_latitude?: number | null;
          gps_longitude?: number | null;
          id?: string;
          make?: string | null;
          media_asset_id?: string;
          model?: string | null;
          offset_time_original_raw?: string | null;
          orientation?: number | null;
          owner_id?: string;
          raw_tags?: Json;
          subsec_time_original_raw?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "media_metadata_extractions_media_asset_id_fkey";
            columns: ["media_asset_id"];
            isOneToOne: false;
            referencedRelation: "media_assets";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "media_metadata_extractions_owner_id_fkey";
            columns: ["owner_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      observation_survey_change_events: {
        Row: {
          changed_at: string;
          changed_by: string;
          id: string;
          new_survey_id: string;
          observation_id: string;
          old_survey_id: string;
          owner_id: string;
          reason: string;
          request_id: string;
        };
        Insert: {
          changed_at?: string;
          changed_by: string;
          id?: string;
          new_survey_id: string;
          observation_id: string;
          old_survey_id: string;
          owner_id: string;
          reason: string;
          request_id: string;
        };
        Update: {
          changed_at?: string;
          changed_by?: string;
          id?: string;
          new_survey_id?: string;
          observation_id?: string;
          old_survey_id?: string;
          owner_id?: string;
          reason?: string;
          request_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "observation_survey_change_events_changed_by_fkey";
            columns: ["changed_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observation_survey_change_events_new_survey_id_fkey";
            columns: ["new_survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observation_survey_change_events_observation_id_fkey";
            columns: ["observation_id"];
            isOneToOne: false;
            referencedRelation: "observations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observation_survey_change_events_old_survey_id_fkey";
            columns: ["old_survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observation_survey_change_events_owner_id_fkey";
            columns: ["owner_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      observation_time_change_events: {
        Row: {
          changed_at: string;
          changed_by: string;
          id: string;
          new_observed_at: string;
          new_source: Database["public"]["Enums"]["observed_at_source"];
          observation_id: string;
          old_observed_at: string;
          old_source: Database["public"]["Enums"]["observed_at_source"];
          owner_id: string;
          reason: string;
        };
        Insert: {
          changed_at?: string;
          changed_by: string;
          id?: string;
          new_observed_at: string;
          new_source: Database["public"]["Enums"]["observed_at_source"];
          observation_id: string;
          old_observed_at: string;
          old_source: Database["public"]["Enums"]["observed_at_source"];
          owner_id: string;
          reason: string;
        };
        Update: {
          changed_at?: string;
          changed_by?: string;
          id?: string;
          new_observed_at?: string;
          new_source?: Database["public"]["Enums"]["observed_at_source"];
          observation_id?: string;
          old_observed_at?: string;
          old_source?: Database["public"]["Enums"]["observed_at_source"];
          owner_id?: string;
          reason?: string;
        };
        Relationships: [
          {
            foreignKeyName: "observation_time_change_events_changed_by_fkey";
            columns: ["changed_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observation_time_change_events_observation_id_fkey";
            columns: ["observation_id"];
            isOneToOne: false;
            referencedRelation: "observations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observation_time_change_events_owner_id_fkey";
            columns: ["owner_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      observations: {
        Row: {
          abundance_text: string | null;
          archived_at: string | null;
          client_sync_id: string | null;
          count_basis: Database["public"]["Enums"]["count_basis"];
          count_value: number | null;
          created_at: string;
          creator_participant_id: string;
          current_scientific_name: string | null;
          current_vernacular_name: string | null;
          id: string;
          identification_status: Database["public"]["Enums"]["identification_status"];
          location_id: string | null;
          location_visibility: Database["public"]["Enums"]["location_visibility"];
          notes: string | null;
          observation_visibility: Database["public"]["Enums"]["observation_visibility"];
          observed_at: string;
          observed_at_source: Database["public"]["Enums"]["observed_at_source"];
          observer_id: string;
          owner_id: string;
          presence: Database["public"]["Enums"]["observation_presence"];
          survey_id: string;
          taxonomic_group: string | null;
          updated_at: string;
        };
        Insert: {
          abundance_text?: string | null;
          archived_at?: string | null;
          client_sync_id?: string | null;
          count_basis?: Database["public"]["Enums"]["count_basis"];
          count_value?: number | null;
          created_at?: string;
          creator_participant_id: string;
          current_scientific_name?: string | null;
          current_vernacular_name?: string | null;
          id?: string;
          identification_status?: Database["public"]["Enums"]["identification_status"];
          location_id?: string | null;
          location_visibility?: Database["public"]["Enums"]["location_visibility"];
          notes?: string | null;
          observation_visibility?: Database["public"]["Enums"]["observation_visibility"];
          observed_at?: string;
          observed_at_source?: Database["public"]["Enums"]["observed_at_source"];
          observer_id?: string;
          owner_id?: string;
          presence?: Database["public"]["Enums"]["observation_presence"];
          survey_id: string;
          taxonomic_group?: string | null;
          updated_at?: string;
        };
        Update: {
          abundance_text?: string | null;
          archived_at?: string | null;
          client_sync_id?: string | null;
          count_basis?: Database["public"]["Enums"]["count_basis"];
          count_value?: number | null;
          created_at?: string;
          creator_participant_id?: string;
          current_scientific_name?: string | null;
          current_vernacular_name?: string | null;
          id?: string;
          identification_status?: Database["public"]["Enums"]["identification_status"];
          location_id?: string | null;
          location_visibility?: Database["public"]["Enums"]["location_visibility"];
          notes?: string | null;
          observation_visibility?: Database["public"]["Enums"]["observation_visibility"];
          observed_at?: string;
          observed_at_source?: Database["public"]["Enums"]["observed_at_source"];
          observer_id?: string;
          owner_id?: string;
          presence?: Database["public"]["Enums"]["observation_presence"];
          survey_id?: string;
          taxonomic_group?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "observations_creator_participant_id_fkey";
            columns: ["creator_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observations_location_id_fkey";
            columns: ["location_id"];
            isOneToOne: false;
            referencedRelation: "locations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observations_observer_id_fkey";
            columns: ["observer_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observations_owner_id_fkey";
            columns: ["owner_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "observations_survey_id_fkey";
            columns: ["survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          },
        ];
      };
      participant_auth_bindings: {
        Row: {
          auth_kind: Database["public"]["Enums"]["participant_auth_kind"];
          auth_subject: string;
          auth_user_id: string | null;
          binding_epoch: number;
          bound_at: string;
          id: string;
          participant_id: string;
          revoke_reason: string | null;
          revoked_at: string | null;
        };
        Insert: {
          auth_kind: Database["public"]["Enums"]["participant_auth_kind"];
          auth_subject: string;
          auth_user_id?: string | null;
          binding_epoch: number;
          bound_at?: string;
          id?: string;
          participant_id: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
        };
        Update: {
          auth_kind?: Database["public"]["Enums"]["participant_auth_kind"];
          auth_subject?: string;
          auth_user_id?: string | null;
          binding_epoch?: number;
          bound_at?: string;
          id?: string;
          participant_id?: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "participant_auth_bindings_participant_id_fkey";
            columns: ["participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
        ];
      };
      participants: {
        Row: {
          created_at: string;
          current_kind: Database["public"]["Enums"]["participant_kind"];
          id: string;
          legacy_profile_id: string | null;
          origin_kind: Database["public"]["Enums"]["participant_kind"];
          status: Database["public"]["Enums"]["participant_status"];
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          current_kind: Database["public"]["Enums"]["participant_kind"];
          id?: string;
          legacy_profile_id?: string | null;
          origin_kind: Database["public"]["Enums"]["participant_kind"];
          status?: Database["public"]["Enums"]["participant_status"];
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          current_kind?: Database["public"]["Enums"]["participant_kind"];
          id?: string;
          legacy_profile_id?: string | null;
          origin_kind?: Database["public"]["Enums"]["participant_kind"];
          status?: Database["public"]["Enums"]["participant_status"];
          updated_at?: string;
        };
        Relationships: [];
      };
      place_change_events: {
        Row: {
          changed_at: string;
          changed_by: string;
          entity_type: Database["public"]["Enums"]["place_change_entity"];
          id: string;
          new_location_id: string | null;
          new_site_id: string | null;
          observation_id: string | null;
          old_location_id: string | null;
          old_site_id: string | null;
          owner_id: string;
          reason: string;
          survey_id: string | null;
        };
        Insert: {
          changed_at?: string;
          changed_by: string;
          entity_type: Database["public"]["Enums"]["place_change_entity"];
          id?: string;
          new_location_id?: string | null;
          new_site_id?: string | null;
          observation_id?: string | null;
          old_location_id?: string | null;
          old_site_id?: string | null;
          owner_id: string;
          reason: string;
          survey_id?: string | null;
        };
        Update: {
          changed_at?: string;
          changed_by?: string;
          entity_type?: Database["public"]["Enums"]["place_change_entity"];
          id?: string;
          new_location_id?: string | null;
          new_site_id?: string | null;
          observation_id?: string | null;
          old_location_id?: string | null;
          old_site_id?: string | null;
          owner_id?: string;
          reason?: string;
          survey_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "place_change_events_changed_by_fkey";
            columns: ["changed_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "place_change_events_new_location_id_fkey";
            columns: ["new_location_id"];
            isOneToOne: false;
            referencedRelation: "locations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "place_change_events_new_site_id_fkey";
            columns: ["new_site_id"];
            isOneToOne: false;
            referencedRelation: "sites";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "place_change_events_observation_id_fkey";
            columns: ["observation_id"];
            isOneToOne: false;
            referencedRelation: "observations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "place_change_events_old_location_id_fkey";
            columns: ["old_location_id"];
            isOneToOne: false;
            referencedRelation: "locations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "place_change_events_old_site_id_fkey";
            columns: ["old_site_id"];
            isOneToOne: false;
            referencedRelation: "sites";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "place_change_events_owner_id_fkey";
            columns: ["owner_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "place_change_events_survey_id_fkey";
            columns: ["survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          },
        ];
      };
      profiles: {
        Row: {
          created_at: string;
          display_name: string;
          id: string;
          role: Database["public"]["Enums"]["profile_role"];
          updated_at: string;
        };
        Insert: {
          created_at?: string;
          display_name?: string;
          id: string;
          role?: Database["public"]["Enums"]["profile_role"];
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          display_name?: string;
          id?: string;
          role?: Database["public"]["Enums"]["profile_role"];
          updated_at?: string;
        };
        Relationships: [];
      };
      program_roles: {
        Row: {
          grant_reason: string;
          granted_at: string;
          granted_by_participant_id: string;
          id: string;
          participant_id: string;
          program_id: string;
          revoke_reason: string | null;
          revoked_at: string | null;
          revoked_by_participant_id: string | null;
          role: Database["public"]["Enums"]["program_role"];
          valid_from: string;
          valid_until: string | null;
        };
        Insert: {
          grant_reason: string;
          granted_at?: string;
          granted_by_participant_id: string;
          id?: string;
          participant_id: string;
          program_id: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
          revoked_by_participant_id?: string | null;
          role?: Database["public"]["Enums"]["program_role"];
          valid_from?: string;
          valid_until?: string | null;
        };
        Update: {
          grant_reason?: string;
          granted_at?: string;
          granted_by_participant_id?: string;
          id?: string;
          participant_id?: string;
          program_id?: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
          revoked_by_participant_id?: string | null;
          role?: Database["public"]["Enums"]["program_role"];
          valid_from?: string;
          valid_until?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "program_roles_granted_by_participant_id_fkey";
            columns: ["granted_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "program_roles_participant_id_fkey";
            columns: ["participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "program_roles_program_id_fkey";
            columns: ["program_id"];
            isOneToOne: false;
            referencedRelation: "programs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "program_roles_revoked_by_participant_id_fkey";
            columns: ["revoked_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
        ];
      };
      programs: {
        Row: {
          archive_reason: string | null;
          archived_at: string | null;
          archived_by_participant_id: string | null;
          created_at: string;
          created_by_participant_id: string;
          id: string;
          name: string;
          state: Database["public"]["Enums"]["program_state"];
        };
        Insert: {
          archive_reason?: string | null;
          archived_at?: string | null;
          archived_by_participant_id?: string | null;
          created_at?: string;
          created_by_participant_id: string;
          id?: string;
          name: string;
          state?: Database["public"]["Enums"]["program_state"];
        };
        Update: {
          archive_reason?: string | null;
          archived_at?: string | null;
          archived_by_participant_id?: string | null;
          created_at?: string;
          created_by_participant_id?: string;
          id?: string;
          name?: string;
          state?: Database["public"]["Enums"]["program_state"];
        };
        Relationships: [
          {
            foreignKeyName: "programs_archived_by_participant_id_fkey";
            columns: ["archived_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "programs_created_by_participant_id_fkey";
            columns: ["created_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
        ];
      };
      session_lifecycle_events: {
        Row: {
          action: string;
          actor_participant_id: string;
          correction_source: string | null;
          correlation_id: string;
          ended_at: string | null;
          expected_field_end_version: number | null;
          field_end_unknown_reason: string | null;
          field_end_version: number;
          field_ended_at: string | null;
          id: string;
          occurred_at: string;
          old_field_end_mode: string | null;
          old_field_ended_at: string | null;
          operation_id: string;
          reason: string;
          requested_field_end_mode: string | null;
          requested_field_ended_at: string | null;
          result: Json;
          survey_id: string;
        };
        Insert: {
          action: string;
          actor_participant_id: string;
          correction_source?: string | null;
          correlation_id: string;
          ended_at?: string | null;
          expected_field_end_version?: number | null;
          field_end_unknown_reason?: string | null;
          field_end_version: number;
          field_ended_at?: string | null;
          id?: string;
          occurred_at: string;
          old_field_end_mode?: string | null;
          old_field_ended_at?: string | null;
          operation_id: string;
          reason: string;
          requested_field_end_mode?: string | null;
          requested_field_ended_at?: string | null;
          result: Json;
          survey_id: string;
        };
        Update: {
          action?: string;
          actor_participant_id?: string;
          correction_source?: string | null;
          correlation_id?: string;
          ended_at?: string | null;
          expected_field_end_version?: number | null;
          field_end_unknown_reason?: string | null;
          field_end_version?: number;
          field_ended_at?: string | null;
          id?: string;
          occurred_at?: string;
          old_field_end_mode?: string | null;
          old_field_ended_at?: string | null;
          operation_id?: string;
          reason?: string;
          requested_field_end_mode?: string | null;
          requested_field_ended_at?: string | null;
          result?: Json;
          survey_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "session_lifecycle_events_actor_participant_id_fkey";
            columns: ["actor_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "session_lifecycle_events_survey_id_fkey";
            columns: ["survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          },
        ];
      };
      session_membership_events: {
        Row: {
          action: Database["public"]["Enums"]["session_membership_event_action"];
          actor_participant_id: string;
          generation: number;
          id: string;
          occurred_at: string;
          participant_id: string;
          reason: string;
          role_after: Database["public"]["Enums"]["session_membership_role"] | null;
          role_before: Database["public"]["Enums"]["session_membership_role"] | null;
          status_after: Database["public"]["Enums"]["session_membership_status"];
          status_before: Database["public"]["Enums"]["session_membership_status"] | null;
          survey_id: string;
          valid_from: string;
          valid_until: string | null;
        };
        Insert: {
          action: Database["public"]["Enums"]["session_membership_event_action"];
          actor_participant_id: string;
          generation: number;
          id?: string;
          occurred_at?: string;
          participant_id: string;
          reason: string;
          role_after?: Database["public"]["Enums"]["session_membership_role"] | null;
          role_before?: Database["public"]["Enums"]["session_membership_role"] | null;
          status_after: Database["public"]["Enums"]["session_membership_status"];
          status_before?: Database["public"]["Enums"]["session_membership_status"] | null;
          survey_id: string;
          valid_from: string;
          valid_until?: string | null;
        };
        Update: {
          action?: Database["public"]["Enums"]["session_membership_event_action"];
          actor_participant_id?: string;
          generation?: number;
          id?: string;
          occurred_at?: string;
          participant_id?: string;
          reason?: string;
          role_after?: Database["public"]["Enums"]["session_membership_role"] | null;
          role_before?: Database["public"]["Enums"]["session_membership_role"] | null;
          status_after?: Database["public"]["Enums"]["session_membership_status"];
          status_before?: Database["public"]["Enums"]["session_membership_status"] | null;
          survey_id?: string;
          valid_from?: string;
          valid_until?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "session_membership_events_actor_participant_id_fkey";
            columns: ["actor_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "session_membership_events_participant_id_fkey";
            columns: ["participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "session_membership_events_survey_id_fkey";
            columns: ["survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          },
        ];
      };
      session_memberships: {
        Row: {
          generation: number;
          grant_reason: string;
          granted_at: string;
          granted_by_participant_id: string;
          participant_id: string;
          revoke_reason: string | null;
          revoked_at: string | null;
          revoked_by_participant_id: string | null;
          role: Database["public"]["Enums"]["session_membership_role"];
          status: Database["public"]["Enums"]["session_membership_status"];
          survey_id: string;
          updated_at: string;
          valid_from: string;
          valid_until: string | null;
        };
        Insert: {
          generation: number;
          grant_reason: string;
          granted_at?: string;
          granted_by_participant_id: string;
          participant_id: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
          revoked_by_participant_id?: string | null;
          role: Database["public"]["Enums"]["session_membership_role"];
          status?: Database["public"]["Enums"]["session_membership_status"];
          survey_id: string;
          updated_at?: string;
          valid_from?: string;
          valid_until?: string | null;
        };
        Update: {
          generation?: number;
          grant_reason?: string;
          granted_at?: string;
          granted_by_participant_id?: string;
          participant_id?: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
          revoked_by_participant_id?: string | null;
          role?: Database["public"]["Enums"]["session_membership_role"];
          status?: Database["public"]["Enums"]["session_membership_status"];
          survey_id?: string;
          updated_at?: string;
          valid_from?: string;
          valid_until?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "session_memberships_granted_by_participant_id_fkey";
            columns: ["granted_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "session_memberships_participant_id_fkey";
            columns: ["participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "session_memberships_revoked_by_participant_id_fkey";
            columns: ["revoked_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "session_memberships_survey_id_fkey";
            columns: ["survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          },
        ];
      };
      site_role_events: {
        Row: {
          action: Database["public"]["Enums"]["site_role_event_action"];
          actor_participant_id: string;
          correlation_id: string;
          generation: number;
          id: string;
          occurred_at: string;
          participant_id: string;
          reason: string;
          role_after: Database["public"]["Enums"]["site_role"] | null;
          role_before: Database["public"]["Enums"]["site_role"] | null;
          site_id: string;
          status_after: Database["public"]["Enums"]["site_role_status"];
          status_before: Database["public"]["Enums"]["site_role_status"] | null;
          valid_from: string;
          valid_until: string | null;
        };
        Insert: {
          action: Database["public"]["Enums"]["site_role_event_action"];
          actor_participant_id: string;
          correlation_id: string;
          generation: number;
          id?: string;
          occurred_at?: string;
          participant_id: string;
          reason: string;
          role_after?: Database["public"]["Enums"]["site_role"] | null;
          role_before?: Database["public"]["Enums"]["site_role"] | null;
          site_id: string;
          status_after: Database["public"]["Enums"]["site_role_status"];
          status_before?: Database["public"]["Enums"]["site_role_status"] | null;
          valid_from: string;
          valid_until?: string | null;
        };
        Update: {
          action?: Database["public"]["Enums"]["site_role_event_action"];
          actor_participant_id?: string;
          correlation_id?: string;
          generation?: number;
          id?: string;
          occurred_at?: string;
          participant_id?: string;
          reason?: string;
          role_after?: Database["public"]["Enums"]["site_role"] | null;
          role_before?: Database["public"]["Enums"]["site_role"] | null;
          site_id?: string;
          status_after?: Database["public"]["Enums"]["site_role_status"];
          status_before?: Database["public"]["Enums"]["site_role_status"] | null;
          valid_from?: string;
          valid_until?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "site_role_events_actor_participant_id_fkey";
            columns: ["actor_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "site_role_events_participant_id_fkey";
            columns: ["participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "site_role_events_site_id_fkey";
            columns: ["site_id"];
            isOneToOne: false;
            referencedRelation: "sites";
            referencedColumns: ["id"];
          },
        ];
      };
      site_roles: {
        Row: {
          generation: number;
          grant_reason: string;
          granted_at: string;
          granted_by_participant_id: string;
          participant_id: string;
          revoke_reason: string | null;
          revoked_at: string | null;
          revoked_by_participant_id: string | null;
          role: Database["public"]["Enums"]["site_role"];
          site_id: string;
          status: Database["public"]["Enums"]["site_role_status"];
          updated_at: string;
          valid_from: string;
          valid_until: string | null;
        };
        Insert: {
          generation: number;
          grant_reason: string;
          granted_at?: string;
          granted_by_participant_id: string;
          participant_id: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
          revoked_by_participant_id?: string | null;
          role: Database["public"]["Enums"]["site_role"];
          site_id: string;
          status?: Database["public"]["Enums"]["site_role_status"];
          updated_at?: string;
          valid_from?: string;
          valid_until?: string | null;
        };
        Update: {
          generation?: number;
          grant_reason?: string;
          granted_at?: string;
          granted_by_participant_id?: string;
          participant_id?: string;
          revoke_reason?: string | null;
          revoked_at?: string | null;
          revoked_by_participant_id?: string | null;
          role?: Database["public"]["Enums"]["site_role"];
          site_id?: string;
          status?: Database["public"]["Enums"]["site_role_status"];
          updated_at?: string;
          valid_from?: string;
          valid_until?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "site_roles_granted_by_participant_id_fkey";
            columns: ["granted_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "site_roles_participant_id_fkey";
            columns: ["participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "site_roles_revoked_by_participant_id_fkey";
            columns: ["revoked_by_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "site_roles_site_id_fkey";
            columns: ["site_id"];
            isOneToOne: false;
            referencedRelation: "sites";
            referencedColumns: ["id"];
          },
        ];
      };
      sites: {
        Row: {
          archived_at: string | null;
          authz_version: number;
          created_at: string;
          creator_participant_id: string;
          description: string | null;
          habitat_types: string[];
          id: string;
          name: string;
          owner_id: string;
          reference_latitude: number | null;
          reference_longitude: number | null;
          updated_at: string;
        };
        Insert: {
          archived_at?: string | null;
          authz_version?: number;
          created_at?: string;
          creator_participant_id: string;
          description?: string | null;
          habitat_types?: string[];
          id?: string;
          name: string;
          owner_id?: string;
          reference_latitude?: number | null;
          reference_longitude?: number | null;
          updated_at?: string;
        };
        Update: {
          archived_at?: string | null;
          authz_version?: number;
          created_at?: string;
          creator_participant_id?: string;
          description?: string | null;
          habitat_types?: string[];
          id?: string;
          name?: string;
          owner_id?: string;
          reference_latitude?: number | null;
          reference_longitude?: number | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "sites_creator_participant_id_fkey";
            columns: ["creator_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "sites_owner_id_fkey";
            columns: ["owner_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      survey_time_change_events: {
        Row: {
          actor_binding_id: string;
          actor_participant_id: string;
          changed_at: string;
          changed_by: string;
          conflict_confirmation_required: boolean;
          id: string;
          new_ended_at: string;
          new_started_at: string;
          old_ended_at: string;
          old_started_at: string;
          outside_observation_count: number;
          reason: string;
          request_id: string;
          review_receipt: string;
          survey_id: string;
        };
        Insert: {
          actor_binding_id: string;
          actor_participant_id: string;
          changed_at?: string;
          changed_by: string;
          conflict_confirmation_required: boolean;
          id?: string;
          new_ended_at: string;
          new_started_at: string;
          old_ended_at: string;
          old_started_at: string;
          outside_observation_count: number;
          reason: string;
          request_id: string;
          review_receipt: string;
          survey_id: string;
        };
        Update: {
          actor_binding_id?: string;
          actor_participant_id?: string;
          changed_at?: string;
          changed_by?: string;
          conflict_confirmation_required?: boolean;
          id?: string;
          new_ended_at?: string;
          new_started_at?: string;
          old_ended_at?: string;
          old_started_at?: string;
          outside_observation_count?: number;
          reason?: string;
          request_id?: string;
          review_receipt?: string;
          survey_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "survey_time_change_events_actor_binding_id_fkey";
            columns: ["actor_binding_id"];
            isOneToOne: false;
            referencedRelation: "participant_auth_bindings";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_time_change_events_actor_participant_id_fkey";
            columns: ["actor_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_time_change_events_changed_by_fkey";
            columns: ["changed_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "survey_time_change_events_survey_id_fkey";
            columns: ["survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          },
        ];
      };
      surveys: {
        Row: {
          air_temperature_c: number | null;
          archived_at: string | null;
          authz_version: number;
          client_sync_id: string | null;
          created_at: string;
          creator_participant_id: string;
          ended_at: string | null;
          field_end_version: number;
          field_ended_at: string | null;
          id: string;
          location_id: string | null;
          notes: string | null;
          observer_id: string;
          owner_id: string;
          program_id: string | null;
          site_id: string;
          started_at: string;
          time_zone: string;
          updated_at: string;
          weather: string | null;
        };
        Insert: {
          air_temperature_c?: number | null;
          archived_at?: string | null;
          authz_version?: number;
          client_sync_id?: string | null;
          created_at?: string;
          creator_participant_id: string;
          ended_at?: string | null;
          field_end_version?: number;
          field_ended_at?: string | null;
          id?: string;
          location_id?: string | null;
          notes?: string | null;
          observer_id?: string;
          owner_id?: string;
          program_id?: string | null;
          site_id: string;
          started_at?: string;
          time_zone?: string;
          updated_at?: string;
          weather?: string | null;
        };
        Update: {
          air_temperature_c?: number | null;
          archived_at?: string | null;
          authz_version?: number;
          client_sync_id?: string | null;
          created_at?: string;
          creator_participant_id?: string;
          ended_at?: string | null;
          field_end_version?: number;
          field_ended_at?: string | null;
          id?: string;
          location_id?: string | null;
          notes?: string | null;
          observer_id?: string;
          owner_id?: string;
          program_id?: string | null;
          site_id?: string;
          started_at?: string;
          time_zone?: string;
          updated_at?: string;
          weather?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "surveys_creator_participant_id_fkey";
            columns: ["creator_participant_id"];
            isOneToOne: false;
            referencedRelation: "participants";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "surveys_location_id_fkey";
            columns: ["location_id"];
            isOneToOne: false;
            referencedRelation: "locations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "surveys_observer_id_fkey";
            columns: ["observer_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "surveys_owner_id_fkey";
            columns: ["owner_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "surveys_program_id_fkey";
            columns: ["program_id"];
            isOneToOne: false;
            referencedRelation: "programs";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "surveys_site_id_fkey";
            columns: ["site_id"];
            isOneToOne: false;
            referencedRelation: "sites";
            referencedColumns: ["id"];
          },
        ];
      };
      v1_archive_state_events: {
        Row: {
          changed_at: string;
          changed_by: string;
          entity_kind: string;
          id: string;
          new_archived_at: string | null;
          observation_id: string | null;
          old_archived_at: string | null;
          reason: string;
          request_id: string;
          survey_id: string;
        };
        Insert: {
          changed_at?: string;
          changed_by: string;
          entity_kind: string;
          id?: string;
          new_archived_at?: string | null;
          observation_id?: string | null;
          old_archived_at?: string | null;
          reason: string;
          request_id: string;
          survey_id: string;
        };
        Update: {
          changed_at?: string;
          changed_by?: string;
          entity_kind?: string;
          id?: string;
          new_archived_at?: string | null;
          observation_id?: string | null;
          old_archived_at?: string | null;
          reason?: string;
          request_id?: string;
          survey_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "v1_archive_state_events_changed_by_fkey";
            columns: ["changed_by"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "v1_archive_state_events_observation_id_fkey";
            columns: ["observation_id"];
            isOneToOne: false;
            referencedRelation: "observations";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "v1_archive_state_events_survey_id_fkey";
            columns: ["survey_id"];
            isOneToOne: false;
            referencedRelation: "surveys";
            referencedColumns: ["id"];
          },
        ];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      archive_observation_v1: {
        Args: {
          p_observation_id: string;
          p_reason: string;
          p_request_id: string;
        };
        Returns: string;
      };
      archive_program: {
        Args: {
          p_correlation_id?: string;
          p_program_id: string;
          p_reason: string;
        };
        Returns: undefined;
      };
      archive_site_v2: {
        Args: { p_correlation_id?: string; p_reason: string; p_site_id: string };
        Returns: undefined;
      };
      archive_survey_v1: {
        Args: { p_reason: string; p_request_id: string; p_survey_id: string };
        Returns: string;
      };
      can_manage_survey_place_correction: {
        Args: { p_survey_id: string };
        Returns: boolean;
      };
      correct_observation_place: {
        Args: {
          p_location_id: string;
          p_observation_id: string;
          p_reason: string;
        };
        Returns: undefined;
      };
      correct_observation_survey_v1: {
        Args: {
          p_new_survey_id: string;
          p_observation_id: string;
          p_old_survey_id: string;
          p_reason: string;
          p_request_id: string;
        };
        Returns: string;
      };
      correct_observation_time: {
        Args: {
          p_observation_id: string;
          p_observed_at: string;
          p_reason: string;
          p_source: Database["public"]["Enums"]["observed_at_source"];
        };
        Returns: undefined;
      };
      correct_official_survey_field_end: {
        Args: {
          p_expected_field_end_version: number;
          p_field_ended_at: string;
          p_operation_id: string;
          p_reason: string;
          p_source: string;
          p_survey_id: string;
        };
        Returns: Json;
      };
      correct_survey_place: {
        Args: {
          p_location_id: string;
          p_reason: string;
          p_site_id: string;
          p_survey_id: string;
        };
        Returns: undefined;
      };
      correct_survey_time_v1: {
        Args: {
          p_confirm_outside_window: boolean;
          p_ended_at: string;
          p_reason: string;
          p_request_id: string;
          p_review_receipt: string;
          p_started_at: string;
          p_survey_id: string;
        };
        Returns: string;
      };
      create_location_v2: {
        Args: {
          p_code: string;
          p_location_type: Database["public"]["Enums"]["location_type"];
          p_name: string;
          p_parent_location_id: string;
          p_site_id: string;
        };
        Returns: string;
      };
      create_official_survey: {
        Args: {
          p_air_temperature_c: number;
          p_client_sync_id: string;
          p_location_id: string;
          p_notes: string;
          p_program_id: string;
          p_site_id: string;
          p_started_at: string;
          p_time_zone: string;
          p_weather: string;
        };
        Returns: string;
      };
      create_program: {
        Args: { p_correlation_id?: string; p_name: string; p_reason: string };
        Returns: string;
      };
      create_site_v2: {
        Args: {
          p_description?: string;
          p_habitat_types?: string[];
          p_name: string;
        };
        Returns: string;
      };
      current_change_reason: { Args: never; Returns: string };
      current_participant: {
        Args: never;
        Returns: {
          auth_kind: Database["public"]["Enums"]["participant_auth_kind"];
          binding_epoch: number;
          binding_id: string;
          current_kind: Database["public"]["Enums"]["participant_kind"];
          origin_kind: Database["public"]["Enums"]["participant_kind"];
          participant_id: string;
        }[];
      };
      end_official_survey: {
        Args: {
          p_field_end_mode: string;
          p_field_end_unknown_reason: string;
          p_field_ended_at: string;
          p_operation_id: string;
          p_reason: string;
          p_survey_id: string;
        };
        Returns: Json;
      };
      ensure_device_installation_context: {
        Args: { p_installation_id: string };
        Returns: {
          auth_context_id: string;
          auth_kind: Database["public"]["Enums"]["participant_auth_kind"];
          binding_epoch: number;
          binding_id: string;
          context_state: Database["public"]["Enums"]["device_installation_state"];
          installation_id: string;
          participant_id: string;
        }[];
      };
      get_legacy_survey_place_catalog: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      get_observation_media_creator_safe: {
        Args: { p_observation_id: string };
        Returns: Json;
      };
      get_observation_survey_correction_history_safe: {
        Args: { p_observation_id: string };
        Returns: Json;
      };
      get_observation_viewer_safe: {
        Args: { p_observation_id: string };
        Returns: Json;
      };
      get_official_session_management_context: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      get_official_session_membership_reconciliation_receipt_safe: {
        Args: {
          p_expected_reason: string;
          p_participant_code: string;
          p_survey_id: string;
        };
        Returns: Json;
      };
      get_official_session_roster_safe: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      get_session_entry_place_catalog: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      get_session_lifecycle_provenance_safe: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      get_session_place_summary: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      get_session_survey_correction_history_safe: {
        Args: { p_survey_id: string };
        Returns: Json;
      };
      get_session_viewer_safe: { Args: { p_survey_id: string }; Returns: Json };
      get_site_safe_catalog: { Args: { p_site_id: string }; Returns: Json };
      grant_global_administrator: {
        Args: {
          p_correlation_id?: string;
          p_participant_id: string;
          p_reason: string;
        };
        Returns: string;
      };
      grant_program_leader: {
        Args: {
          p_correlation_id?: string;
          p_participant_id: string;
          p_program_id: string;
          p_reason: string;
          p_valid_until: string;
        };
        Returns: string;
      };
      grant_session_membership: {
        Args: {
          p_participant_id: string;
          p_reason: string;
          p_role: Database["public"]["Enums"]["session_membership_role"];
          p_survey_id: string;
          p_valid_from: string;
          p_valid_until: string;
        };
        Returns: number;
      };
      grant_site_role: {
        Args: {
          p_correlation_id?: string;
          p_participant_id: string;
          p_reason: string;
          p_role: Database["public"]["Enums"]["site_role"];
          p_site_id: string;
          p_valid_until: string;
        };
        Returns: number;
      };
      is_current_global_administrator: { Args: never; Returns: boolean };
      list_accessible_sites_safe: { Args: never; Returns: Json[] };
      list_active_leader_programs_safe: { Args: never; Returns: Json };
      list_leader_programs_for_session_management_safe: {
        Args: never;
        Returns: Json;
      };
      list_official_sessions_for_management_safe: {
        Args: { p_program_id: string };
        Returns: Json;
      };
      list_v1_observation_survey_targets: {
        Args: { p_observation_id: string };
        Returns: {
          ended_at: string;
          site_id: string;
          site_name: string;
          started_at: string;
          survey_id: string;
          time_zone: string;
        }[];
      };
      resolve_safe_place_history_labels: {
        Args: { p_location_ids: string[]; p_site_ids: string[] };
        Returns: Json;
      };
      restore_observation_v1: {
        Args: {
          p_observation_id: string;
          p_reason: string;
          p_request_id: string;
        };
        Returns: string;
      };
      restore_survey_v1: {
        Args: { p_reason: string; p_request_id: string; p_survey_id: string };
        Returns: string;
      };
      review_survey_time_v1: {
        Args: {
          p_ended_at: string;
          p_request_id: string;
          p_started_at: string;
          p_survey_id: string;
        };
        Returns: {
          confirmation_required: boolean;
          outside_observation_count: number;
          review_receipt: string;
        }[];
      };
      revoke_global_administrator: {
        Args: {
          p_correlation_id?: string;
          p_participant_id: string;
          p_reason: string;
        };
        Returns: undefined;
      };
      revoke_program_leader: {
        Args: {
          p_correlation_id?: string;
          p_participant_id: string;
          p_program_id: string;
          p_reason: string;
        };
        Returns: undefined;
      };
      revoke_session_membership: {
        Args: {
          p_participant_id: string;
          p_reason: string;
          p_survey_id: string;
        };
        Returns: number;
      };
      revoke_site_role: {
        Args: {
          p_correlation_id?: string;
          p_participant_id: string;
          p_reason: string;
          p_site_id: string;
        };
        Returns: number;
      };
      update_location_safe: {
        Args: {
          p_code: string;
          p_location_id: string;
          p_location_type: Database["public"]["Enums"]["location_type"];
          p_name: string;
          p_parent_location_id: string;
        };
        Returns: Json;
      };
      update_site_safe: {
        Args: {
          p_description: string;
          p_habitat_types: string[];
          p_name: string;
          p_site_id: string;
        };
        Returns: Json;
      };
      upgrade_site_authorization: {
        Args: {
          p_correlation_id?: string;
          p_location_reviews: Json;
          p_reason: string;
          p_site_id: string;
          p_site_review: Json;
        };
        Returns: undefined;
      };
      upgrade_survey_authorization: {
        Args: {
          p_correlation_id?: string;
          p_program_id: string;
          p_reason: string;
          p_survey_id: string;
        };
        Returns: undefined;
      };
      verify_participant_code_for_session: {
        Args: { p_participant_code: string; p_survey_id: string };
        Returns: boolean;
      };
    };
    Enums: {
      capture_time_source:
        | "device_file_time"
        | "exif"
        | "container_metadata"
        | "overlay"
        | "manual"
        | "exif_assumed_zone"
        | "filename"
        | "supporting_evidence";
      count_basis: "exact" | "estimate" | "minimum" | "not_counted";
      device_installation_state: "active" | "retired" | "revoked" | "anonymized";
      identification_status: "unidentified" | "provisional" | "confirmed";
      location_type:
        "area" | "subarea" | "route" | "transect" | "camera_station" | "monitoring_point" | "other";
      location_visibility: "exact" | "approximate" | "hidden";
      media_derivative_kind: "preview" | "thumbnail" | "poster";
      media_role: "original" | "supporting_evidence";
      media_type: "image" | "video";
      observation_presence: "present" | "absent" | "uncertain";
      observation_visibility: "private" | "members" | "public";
      observed_at_source:
        | "device_clock"
        | "exif"
        | "exif_assumed_zone"
        | "filename"
        | "file_time"
        | "supporting_evidence"
        | "manual"
        | "unknown";
      participant_auth_kind: "anonymous" | "permanent";
      participant_kind: "guest" | "account";
      participant_status: "active" | "claimed" | "disabled" | "retained";
      place_change_entity: "survey" | "observation";
      profile_role: "admin" | "member";
      program_role: "leader";
      program_state: "active" | "archived";
      security_audit_action:
        | "participant_backfilled"
        | "participant_provisioned"
        | "auth_binding_backfilled"
        | "auth_binding_created"
        | "auth_binding_revoked"
        | "global_admin_backfilled"
        | "global_admin_granted"
        | "global_admin_revoked"
        | "program_created"
        | "program_archived"
        | "program_leader_granted"
        | "program_leader_revoked"
        | "survey_authz_upgraded"
        | "site_authz_upgraded"
        | "site_archived"
        | "official_survey_created"
        | "official_session_ended"
        | "official_session_field_end_corrected";
      security_audit_actor_kind: "system" | "participant";
      security_audit_target_type:
        | "participant"
        | "auth_binding"
        | "global_administrator"
        | "program"
        | "program_role"
        | "survey"
        | "site";
      session_membership_event_action: "granted" | "role_changed" | "revoked";
      session_membership_role: "viewer" | "contributor";
      session_membership_status: "active" | "revoked";
      site_role: "viewer" | "steward";
      site_role_event_action: "granted" | "role_changed" | "revoked";
      site_role_status: "active" | "revoked";
      upload_status: "pending" | "uploaded" | "failed";
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema["CompositeTypes"] | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  private: {
    Enums: {
      official_survey_start_mode: ["server_time", "explicit"],
    },
  },
  public: {
    Enums: {
      capture_time_source: [
        "device_file_time",
        "exif",
        "container_metadata",
        "overlay",
        "manual",
        "exif_assumed_zone",
        "filename",
        "supporting_evidence",
      ],
      count_basis: ["exact", "estimate", "minimum", "not_counted"],
      device_installation_state: ["active", "retired", "revoked", "anonymized"],
      identification_status: ["unidentified", "provisional", "confirmed"],
      location_type: [
        "area",
        "subarea",
        "route",
        "transect",
        "camera_station",
        "monitoring_point",
        "other",
      ],
      location_visibility: ["exact", "approximate", "hidden"],
      media_derivative_kind: ["preview", "thumbnail", "poster"],
      media_role: ["original", "supporting_evidence"],
      media_type: ["image", "video"],
      observation_presence: ["present", "absent", "uncertain"],
      observation_visibility: ["private", "members", "public"],
      observed_at_source: [
        "device_clock",
        "exif",
        "exif_assumed_zone",
        "filename",
        "file_time",
        "supporting_evidence",
        "manual",
        "unknown",
      ],
      participant_auth_kind: ["anonymous", "permanent"],
      participant_kind: ["guest", "account"],
      participant_status: ["active", "claimed", "disabled", "retained"],
      place_change_entity: ["survey", "observation"],
      profile_role: ["admin", "member"],
      program_role: ["leader"],
      program_state: ["active", "archived"],
      security_audit_action: [
        "participant_backfilled",
        "participant_provisioned",
        "auth_binding_backfilled",
        "auth_binding_created",
        "auth_binding_revoked",
        "global_admin_backfilled",
        "global_admin_granted",
        "global_admin_revoked",
        "program_created",
        "program_archived",
        "program_leader_granted",
        "program_leader_revoked",
        "survey_authz_upgraded",
        "site_authz_upgraded",
        "site_archived",
        "official_survey_created",
        "official_session_ended",
        "official_session_field_end_corrected",
      ],
      security_audit_actor_kind: ["system", "participant"],
      security_audit_target_type: [
        "participant",
        "auth_binding",
        "global_administrator",
        "program",
        "program_role",
        "survey",
        "site",
      ],
      session_membership_event_action: ["granted", "role_changed", "revoked"],
      session_membership_role: ["viewer", "contributor"],
      session_membership_status: ["active", "revoked"],
      site_role: ["viewer", "steward"],
      site_role_event_action: ["granted", "role_changed", "revoked"],
      site_role_status: ["active", "revoked"],
      upload_status: ["pending", "uploaded", "failed"],
    },
  },
} as const;
