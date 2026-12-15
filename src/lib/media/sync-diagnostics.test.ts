import { describe, expect, it } from "vitest";
import { mediaDiagnostic, readMediaDiagnostic, formatMediaDiagnostic } from "./sync-diagnostics";
import { safeMediaValidationMessage } from "./validation-diagnostics";

describe("bounded media sync diagnostics", () => {
  it("retains only structured status and rejects raw status text", () => {
    expect(
      mediaDiagnostic("DIRECT_UPLOAD", {
        statusCode: "403",
        message: "https://secret/token.jpg JWT EXIF GPS",
      }),
    ).toEqual({ stage: "DIRECT_UPLOAD", code: "http_error", httpStatus: 403 });
    expect(mediaDiagnostic("DIRECT_UPLOAD", new Error("403 https://secret"))).toEqual({
      stage: "DIRECT_UPLOAD",
      code: "unknown_error",
    });
    for (const status of [0, 600, Infinity, NaN, 403.1, "403 private", " 403"]) {
      expect(mediaDiagnostic("DIRECT_UPLOAD", { status }).httpStatus).toBeUndefined();
    }
  });
  it("reads TUS structured status without reading URL or body", () => {
    expect(
      mediaDiagnostic("TUS_UPLOAD", {
        originalResponse: {
          getStatus: () => 500,
          getBody: () => {
            throw new Error("must not read");
          },
          getURL: () => {
            throw new Error("must not read");
          },
        },
      }),
    ).toEqual({ stage: "TUS_UPLOAD", code: "http_error", httpStatus: 500 });
  });
  it("maps network, database, auth and framework codes without copying detail", () => {
    expect(
      mediaDiagnostic("DIRECT_UPLOAD", { originalError: new TypeError("Failed to fetch") }).code,
    ).toBe("network_error");
    expect(
      mediaDiagnostic("PREPARE_EXTRACTION", { code: "23514", message: "private row" }).code,
    ).toBe("check_violation");
    expect(mediaDiagnostic("PREPARE_AUTH", { name: "AuthSessionMissingError" }).code).toBe(
      "session_missing",
    );
    expect(
      mediaDiagnostic("PREPARE_ACTION", { __NEXT_ERROR_CODE: "E394", message: "private response" })
        .code,
    ).toBe("unexpected_response");
  });
  it("reconstructs boundary values and excludes all extra fields", () => {
    const d = readMediaDiagnostic({
      stage: "DIRECT_UPLOAD",
      code: "http_error",
      httpStatus: 403,
      url: "secret",
      body: "secret",
      jwt: "secret",
      message: "secret",
    });
    expect(d).toEqual({ stage: "DIRECT_UPLOAD", code: "http_error", httpStatus: 403 });
    expect(formatMediaDiagnostic(d!)).toBe("DIRECT_UPLOAD:http_403");
    expect(readMediaDiagnostic({ stage: "secret", code: "http_error" })).toBeNull();
    expect(readMediaDiagnostic({ stage: "DIRECT_UPLOAD", code: "secret" })).toBeNull();
  });
  it("retains only the existing schema path/code vocabulary", () => {
    const safe =
      "メディア情報が不正です [prepareMediaUpload.schema: extraction.exif_width:too_small]";
    expect(safeMediaValidationMessage(safe)).toBe(safe);
    for (const value of [
      "storage: https://secret",
      safe.replace("exif_width", "secret"),
      safe.replace("too_small", "secret"),
      safe + "secret",
    ])
      expect(safeMediaValidationMessage(value)).toBeNull();
  });
});

describe("extraction structured database diagnostics", () => {
  it.each([
    ["23514", "check_violation"],
    ["23502", "not_null_violation"],
    ["22003", "numeric_out_of_range"],
    ["22001", "string_too_long"],
    ["22P05", "invalid_unicode"],
    ["22P02", "invalid_text_representation"],
    ["22007", "invalid_datetime"],
    ["22008", "invalid_datetime"],
  ])("preserves %s before HTTP status", (code, expected) => {
    const diagnostic = mediaDiagnostic("PREPARE_EXTRACTION", { code, status: 400 });
    expect(diagnostic).toEqual({ stage: "PREPARE_EXTRACTION", code: expected, httpStatus: 400 });
    expect(readMediaDiagnostic(JSON.parse(JSON.stringify(diagnostic)))).toEqual(diagnostic);
    expect(formatMediaDiagnostic(diagnostic)).toBe(`PREPARE_EXTRACTION:${expected} (http_400)`);
  });

  it.each([
    "XX000",
    "__proto__",
    "constructor",
    "22P05 private",
    " 23514",
    23514,
    null,
    {},
    ["23514"],
  ])("ignores unmapped or malformed code %j", (code) => {
    expect(mediaDiagnostic("PREPARE_EXTRACTION", { code, statusCode: "400" })).toEqual({
      stage: "PREPARE_EXTRACTION",
      code: "http_error",
      httpStatus: 400,
    });
  });

  it("preserves known safe codes before HTTP and otherwise uses the generic fallback", () => {
    for (const code of ["permission_denied", "network_error"] as const) {
      expect(mediaDiagnostic("PREPARE_EXTRACTION", { code, status: 400 }).code).toBe(code);
    }
    expect(mediaDiagnostic("PREPARE_EXTRACTION", { code: "42501", status: 403 }).code).toBe(
      "permission_denied",
    );
    expect(mediaDiagnostic("PREPARE_EXTRACTION", { code: "XX000" }, "server_error")).toEqual({
      stage: "PREPARE_EXTRACTION",
      code: "server_error",
    });
    for (const status of [0, 600, 400.1, Infinity, NaN, "400 private"]) {
      expect(mediaDiagnostic("PREPARE_EXTRACTION", { code: "22P05", status })).toEqual({
        stage: "PREPARE_EXTRACTION",
        code: "invalid_unicode",
      });
    }
    expect(mediaDiagnostic("DIRECT_UPLOAD", { code: "22P05", status: 400 }).code).toBe(
      "http_error",
    );
  });

  it.each(["22P05", "unknown"])("never reads sensitive fields even for %s", (code) => {
    const error = { code, status: 400 };
    for (const key of [
      "message",
      "details",
      "hint",
      "constraint",
      "column",
      "raw_tags",
      "originalResponse",
      "originalError",
      "name",
    ]) {
      Object.defineProperty(error, key, {
        enumerable: true,
        get() {
          throw new Error("sensitive field read");
        },
      });
    }
    expect(mediaDiagnostic("PREPARE_EXTRACTION", error)).toEqual({
      stage: "PREPARE_EXTRACTION",
      code: code === "22P05" ? "invalid_unicode" : "http_error",
      httpStatus: 400,
    });
    expect(
      mediaDiagnostic(
        "PREPARE_EXTRACTION",
        { message: "22P05 http_400 private", details: "23514", hint: "secret" },
        "server_error",
      ),
    ).toEqual({ stage: "PREPARE_EXTRACTION", code: "server_error" });
  });
});
