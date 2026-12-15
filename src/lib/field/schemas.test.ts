import { describe, expect, it } from "vitest";
import {
  createObservationSchema,
  normalizedObservationFieldsSchema,
  correctObservationPlaceSchema,
  correctObservationSurveySchema,
  correctSurveyPlaceSchema,
  firstIssueMessage,
  updateSiteSchema,
  updateObservationSchema,
} from "./schemas";

const survey = "11111111-1111-4111-8111-111111111111";
const site = "22222222-2222-4222-8222-222222222222";

describe("place-correction schemas", () => {
  it("require a non-blank reason for survey and observation corrections", () => {
    const blank = correctSurveyPlaceSchema.safeParse({
      survey_id: survey,
      site_id: site,
      location_id: "",
      reason: "   ",
    });
    expect(blank.success).toBe(false);
    if (!blank.success) expect(firstIssueMessage(blank.error)).toBe("訂正理由を入力してください");

    const ok = correctSurveyPlaceSchema.safeParse({
      survey_id: survey,
      site_id: site,
      location_id: "",
      reason: " B地区で実施 ",
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data).toMatchObject({ location_id: null, reason: "B地区で実施" });

    expect(
      correctObservationPlaceSchema.safeParse({
        observation_id: survey,
        location_id: "",
        reason: "",
      }).success,
    ).toBe(false);
  });

  it("site edits need a name but no reason", () => {
    expect(updateSiteSchema.safeParse({ site_id: site, name: "  ", description: "" }).success).toBe(
      false,
    );
    const ok = updateSiteSchema.safeParse({
      site_id: site,
      name: "合成調査地・公開候補試験",
      description: "",
    });
    expect(ok.success).toBe(true);
    if (ok.success) expect(ok.data.description).toBeNull();
  });
});

describe("queue payload round-trip", () => {
  it("a form-parsed observation (nulls, numbers) is accepted by the server-side normalized schema", () => {
    const form = createObservationSchema.safeParse({
      survey_id: survey,
      location_id: "",
      observed_at: "2026-08-23T10:00:39",
      observed_at_source: "exif",
      current_vernacular_name: "ニホンアマガエル",
      current_scientific_name: "",
      taxonomic_group: "",
      presence: "present",
      count_value: "",
      count_basis: "not_counted",
      abundance_text: "",
      identification_status: "unidentified",
      location_visibility: "exact",
      notes: "",
    });
    expect(form.success).toBe(true);
    if (!form.success) return;
    expect(form.data.count_value).toBeNull();
    expect(form.data.current_scientific_name).toBeNull();
    const server = normalizedObservationFieldsSchema.safeParse(form.data);
    expect(server.success).toBe(true);
    // Form-string rules must NOT be applied to the normalized payload.
    expect(
      normalizedObservationFieldsSchema.safeParse({ ...form.data, count_value: "3" }).success,
    ).toBe(false);
  });
});

describe("observation count semantics", () => {
  const fields = {
    current_vernacular_name: "",
    current_scientific_name: "",
    taxonomic_group: "",
    presence: "present",
    abundance_text: "",
    identification_status: "unidentified",
    location_visibility: "exact",
    notes: "",
  };

  it("keeps blank, zero, and an entered count distinct", () => {
    expect(
      updateObservationSchema.safeParse({
        ...fields,
        observation_id: survey,
        count_value: "",
        count_basis: "not_counted",
      }).success,
    ).toBe(true);
    expect(
      updateObservationSchema.safeParse({
        ...fields,
        observation_id: survey,
        count_value: "0",
        count_basis: "exact",
      }).success,
    ).toBe(true);
    expect(
      updateObservationSchema.safeParse({
        ...fields,
        observation_id: survey,
        count_value: "1",
        count_basis: "not_counted",
      }).success,
    ).toBe(false);
  });

  it("allows not-found only with blank or zero count", () => {
    expect(
      updateObservationSchema.safeParse({
        ...fields,
        observation_id: survey,
        presence: "absent",
        count_value: "0",
        count_basis: "exact",
      }).success,
    ).toBe(true);
    expect(
      updateObservationSchema.safeParse({
        ...fields,
        observation_id: survey,
        presence: "absent",
        count_value: "2",
        count_basis: "estimate",
      }).success,
    ).toBe(false);
  });
});

describe("survey-correction reasons", () => {
  const base = {
    observation_id: survey,
    old_survey_id: "22222222-2222-4222-8222-222222222222",
    new_survey_id: "33333333-3333-4333-8333-333333333333",
    request_id: "44444444-4444-4444-8444-444444444444",
  };

  it("stores a selected reason as readable history text", () => {
    const parsed = correctObservationSurveySchema.safeParse({
      ...base,
      reason_code: "wrong_date",
      reason_other: "",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.reason).toBe("調査日を選び間違えた");
  });

  it("requires a concrete explanation for other and never selects a reason implicitly", () => {
    expect(
      correctObservationSurveySchema.safeParse({ ...base, reason_code: "", reason_other: "" })
        .success,
    ).toBe(false);
    expect(
      correctObservationSurveySchema.safeParse({
        ...base,
        reason_code: "other",
        reason_other: "  ",
      }).success,
    ).toBe(false);
    const parsed = correctObservationSurveySchema.safeParse({
      ...base,
      reason_code: "other",
      reason_other: "紙の記録番号を取り違えた",
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.reason).toBe("その他: 紙の記録番号を取り違えた");
  });
});
