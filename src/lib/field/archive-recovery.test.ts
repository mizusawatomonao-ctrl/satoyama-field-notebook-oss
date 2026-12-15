import { describe, expect, it } from "vitest";
import {
  ARCHIVE_REASON_CHOICES,
  ARCHIVE_RETRY_MESSAGE,
  ARCHIVE_UNAVAILABLE_MESSAGE,
  archiveRecoveryError,
  canonicalArchiveReason,
  parseArchiveRequest,
  surveyLifecycle,
  type ArchiveOperation,
} from "./archive-recovery";

describe("Accepted human reasons", () => {
  const accepted = {
    archive_observation: [
      "誤って登録した",
      "重複して登録した",
      "正しい調査へ整理したため不要",
      "調査対象外だった",
      "その他",
    ],
    restore_observation: [
      "誤ってアーカイブした",
      "内容を再確認して有効と判断した",
      "訂正するため一時的に復元する",
      "その他",
    ],
    archive_survey: [
      "誤って作成した",
      "Observationを正しいSurveyへ移して不要になった",
      "重複して作成した",
      "その他",
    ],
    restore_survey: [
      "誤ってアーカイブした",
      "内容を再確認して有効と判断した",
      "訂正作業のため復元する",
      "その他",
    ],
  };
  for (const operation of Object.keys(accepted) as ArchiveOperation[]) {
    it(operation, () => {
      expect(ARCHIVE_REASON_CHOICES[operation]).toEqual(accepted[operation]);
      for (const choice of accepted[operation].filter((value) => value !== "その他"))
        expect(canonicalArchiveReason(operation, choice, "ignored")).toEqual({ reason: choice });
      expect(canonicalArchiveReason(operation, "その他", " \n ")).toHaveProperty("error");
      expect(canonicalArchiveReason(operation, "その他", "  理由\n ")).toEqual({
        reason: "その他: 理由",
      });
      expect(canonicalArchiveReason(operation, "その他", "あ".repeat(1995))).toHaveProperty(
        "reason",
      );
      expect(canonicalArchiveReason(operation, "その他", "あ".repeat(1996))).toHaveProperty(
        "error",
      );
      expect(canonicalArchiveReason(operation, "その他", "😀".repeat(1995))).toHaveProperty(
        "reason",
      );
      expect(canonicalArchiveReason(operation, "fabricated", "reason")).toHaveProperty("error");
    });
  }
});

it("checks both SQLSTATE and exact stable message and never echoes private details", () => {
  for (const [message, code] of [
    ["archive_recovery_reason_required", "22023"],
    ["archive_recovery_invalid_request", "22023"],
    ["archive_recovery_unavailable", "42501"],
    ["archive_recovery_v1_required", "42501"],
    ["archive_recovery_already_archived", "23514"],
    ["archive_recovery_not_archived", "23514"],
    ["archive_recovery_active_observations", "23514"],
    ["archive_recovery_request_conflict", "23505"],
    ["archive_recovery_lifecycle_conflict", "23514"],
  ]) {
    const result = archiveRecoveryError({
      code,
      message,
      details: "private reason / unrelated id",
    } as { code: string; message: string });
    expect(result).not.toBe(ARCHIVE_RETRY_MESSAGE);
    expect(result).not.toMatch(/private|archive_recovery|unrelated/);
    expect(archiveRecoveryError({ code: "XX000", message })).toBe(ARCHIVE_RETRY_MESSAGE);
    expect(archiveRecoveryError({ code, message: `${message}: private reason` })).toBe(
      code === "42501" ? ARCHIVE_UNAVAILABLE_MESSAGE : ARCHIVE_RETRY_MESSAGE,
    );
  }
  expect(archiveRecoveryError({ code: "22P02", message: "private uuid" })).toBe(
    archiveRecoveryError({ code: "22023", message: "archive_recovery_invalid_request" }),
  );
  expect(archiveRecoveryError(null)).toBe(ARCHIVE_RETRY_MESSAGE);
  expect(archiveRecoveryError({ message: "constructor" })).toBe(ARCHIVE_RETRY_MESSAGE);
});

it("requires explicit confirmation and valid target/request UUIDs", () => {
  const form = new FormData();
  form.set("target_id", "11111111-1111-4111-8111-111111111111");
  form.set("request_id", "22222222-2222-4222-8222-222222222222");
  form.set("reason_choice", "誤って登録した");
  expect(parseArchiveRequest("archive_observation", form)).toHaveProperty("error");
  form.set("confirmed", "on");
  expect(parseArchiveRequest("archive_observation", form)).toHaveProperty(
    "reason",
    "誤って登録した",
  );
  for (const key of ["target_id", "request_id"]) {
    const copy = new FormData();
    for (const [name, value] of form) copy.set(name, value);
    copy.set(key, "private-invalid-id");
    expect(parseArchiveRequest("archive_observation", copy)).toHaveProperty("error");
  }
});

it("archive precedes ended and open, without modifying ended_at", () => {
  expect(surveyLifecycle({ archived_at: "now", ended_at: null })).toBe("archived");
  expect(surveyLifecycle({ archived_at: "now", ended_at: "then" })).toBe("archived");
  expect(surveyLifecycle({ archived_at: null, ended_at: "then" })).toBe("ended");
  expect(surveyLifecycle({ archived_at: null, ended_at: null })).toBe("open");
});
