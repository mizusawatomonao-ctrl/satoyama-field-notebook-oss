import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import { ALLOWED_MIME_TYPES } from "../validate";
import {
  intentSchema,
  reservationSchema,
  NATIVE_MAX_BYTES,
  type Intent,
  type Reservation,
  type Receipt,
  type UploadResult,
  resumeRequestSchema,
  type ResumeRequest,
} from "./contract";
import { uploadNativeOriginal } from "./upload";
import { readOriginalBytes, ORIGINAL_MISMATCH_MESSAGE } from "./original-file";

export type OriginalIdentity = { size: number; mime: string; sha256: string };

export type MediaPhase =
  | "selected"
  | "validating"
  | "reserving"
  | "uploading"
  | "reconciling"
  | "finalized"
  | "deleted"
  | "uncertain"
  | "unavailable";
export interface OperationState {
  pending?: boolean;
  hasFile?: boolean;
  phase: MediaPhase;
  filename?: string;
  receipt?: Receipt;
  message?: string;
}
export interface OperationDependencies {
  assertCurrent(): void;
  call(input: unknown): Promise<UploadResult>;
  storage: SupabaseClient["storage"];
}
const pendingSchema = z.strictObject({
  intent: intentSchema,
  reservation: reservationSchema.optional(),
  resume_requests: z.array(resumeRequestSchema).optional(),
});

export async function originalDigest(file: Blob) {
  if (!ALLOWED_MIME_TYPES.includes(file.type)) throw new Error("対応していない形式です。");
  if (file.size < 1) throw new Error("空のファイルは登録できません。");
  if (file.size > NATIVE_MAX_BYTES) throw new Error("技術上限の45MiBを超えています。");
  const bytes = await crypto.subtle.digest("SHA-256", await readOriginalBytes(file));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** One in-memory File and one operation. Journal contains descriptors only,
 * scoped by the component to full binding + Observation. Never a File vault. */
export class NativeMediaOperation {
  file?: File;
  intent?: Intent;
  reservation?: Reservation;
  resumeRequests: ResumeRequest[] = [];
  busy = false;
  state: OperationState = { phase: "selected" };
  private disposed = false;
  private original?: { file: File; digest?: string };
  constructor(
    readonly observationId: string,
    private changed: (state: OperationState) => void,
    private journal?: { read(): string | null; write(value: string | null): void | Promise<void> },
  ) {
    try {
      const saved = pendingSchema.safeParse(JSON.parse(journal?.read() ?? "null"));
      if (saved.success && saved.data.intent.observationId === observationId) {
        this.intent = saved.data.intent;
        if (saved.data.reservation && !this.matches(saved.data.reservation)) throw new Error();
        this.reservation = saved.data.reservation;
        this.resumeRequests = saved.data.resume_requests ?? [];
        if (
          this.resumeRequests.some(
            (r) =>
              r.permit &&
              (r.permit.reservation_id !== this.reservation?.id ||
                r.permit.request_id !== r.request_id),
          )
        )
          throw new Error();
        this.state = {
          phase: "uncertain",
          pending: true,
          message: "未完了の操作を再照合できます。必要なら同じ原本を再選択してください。",
        };
      }
    } catch {
      /* Unavailable/malformed journal is never authority. */
    }
  }
  dispose() {
    this.disposed = true;
    this.file = undefined;
    this.original = undefined;
  }
  suspend() {
    if (this.state.phase !== "finalized")
      this.emit({ phase: this.intent ? "uncertain" : "selected", filename: this.file?.name });
  }
  /** Explicitly stop this acknowledged deleted operation. File bytes are kept;
   * durable VLF journals ignore null and retain their provenance independently. */
  async retireDeleted(assertCurrent: () => void) {
    assertCurrent();
    if (this.disposed || this.busy || this.state.phase !== "deleted")
      throw new Error("not_terminal");
    await this.journal?.write(null);
    assertCurrent();
  }
  private emit(state: OperationState) {
    if (!this.disposed) {
      this.state = { ...state, pending: !!this.intent, hasFile: !!this.file };
      this.changed(this.state);
    }
  }
  private async persist() {
    // Fail before a request if recovery metadata cannot be retained.
    await this.journal?.write(
      this.intent
        ? JSON.stringify({
            intent: this.intent,
            reservation: this.reservation,
            ...(this.resumeRequests.length ? { resume_requests: this.resumeRequests } : {}),
          })
        : null,
    );
  }
  private matches(r: Reservation) {
    const i = this.intent;
    return (
      !!i &&
      r.operation_id === i.operationId &&
      r.observation_id === i.observationId &&
      r.expected_size_bytes === i.size &&
      r.expected_mime_type === i.mime &&
      r.expected_sha256 === i.sha256 &&
      (!this.reservation ||
        (r.id === this.reservation.id && r.storage_path === this.reservation.storage_path))
    );
  }
  rejectOriginal(message = ORIGINAL_MISMATCH_MESSAGE) {
    if (this.state.phase !== "finalized")
      this.emit({
        phase: this.intent ? "uncertain" : "unavailable",
        filename: this.original?.file.name,
        message,
      });
  }
  async select(
    file: File,
    assertCurrent: () => void,
    expected?: OriginalIdentity,
  ): Promise<boolean> {
    if (this.busy || this.disposed || this.state.phase === "finalized") return false;
    this.busy = true;
    const previous = this.file;
    try {
      assertCurrent();
      // Bind even a failed first read. File metadata alone is never identity proof.
      if (!this.intent && !expected) this.original ??= { file };
      const original = this.original;
      if (
        original &&
        (original.file.name !== file.name ||
          original.file.type !== file.type ||
          original.file.size !== file.size)
      )
        throw new Error(ORIGINAL_MISMATCH_MESSAGE);
      this.emit({ phase: "validating", filename: file.name });
      if (original && original.file !== file && !original.digest && !this.intent && !expected) {
        original.digest = await originalDigest(original.file);
        assertCurrent();
      }
      const digest = await originalDigest(file);
      assertCurrent();
      if (this.disposed) return false;
      const identity = this.intent ?? expected;
      if (
        (original?.digest && original.digest !== digest) ||
        (identity &&
          (identity.size !== file.size ||
            identity.mime !== file.type ||
            identity.sha256 !== digest))
      )
        throw new Error(ORIGINAL_MISMATCH_MESSAGE);
      if (
        this.intent &&
        (this.intent.size !== file.size ||
          this.intent.mime !== file.type ||
          this.intent.sha256 !== digest)
      )
        throw new Error("未完了の操作と異なる原本です。同じ原本を選択してください。");
      this.file = file;
      this.original = { file: original?.file ?? file, digest };
      this.emit({ phase: "selected", filename: file.name });
      return true;
    } catch (error) {
      if (this.disposed) return false;
      this.file = previous;
      this.emit({
        phase: this.intent ? "uncertain" : "unavailable",
        filename: previous?.name,
        message: error instanceof Error ? error.message : "原本を確認できません。",
      });
      return false;
    } finally {
      this.busy = false;
    }
  }
  async run(deps: OperationDependencies, options: { resumeExpired?: boolean } = {}) {
    if (
      this.busy ||
      this.disposed ||
      this.state.phase === "finalized" ||
      this.state.phase === "deleted" ||
      (!this.file && !this.intent)
    )
      return;
    const assertCurrent = () => {
      deps.assertCurrent();
      if (this.disposed) throw new Error("view_closed");
    };
    this.busy = true;
    const phase = (value: MediaPhase) => {
      assertCurrent();
      this.emit({ phase: value, filename: this.file?.name });
    };
    try {
      assertCurrent();
      if (!this.intent) {
        phase("validating");
        const sha256 = await originalDigest(this.file!);
        assertCurrent();
        if (this.disposed) return;
        if (this.original?.digest !== sha256) throw new Error(ORIGINAL_MISMATCH_MESSAGE);
        this.intent = {
          observationId: this.observationId,
          operationId: crypto.randomUUID(),
          size: this.file!.size,
          mime: this.file!.type,
          sha256,
        };
      }
      await this.persist();
      if (!this.reservation) {
        phase("reserving");
        const result = await deps.call({ action: "reserve", ...this.intent });
        assertCurrent();
        if (result.status === "deleted") {
          this.emit({
            phase: "deleted",
            filename: this.file?.name,
            message: "この写真のサーバー同期は終了しています。端末の原本は保持されています。",
          });
          return;
        }
        if (result.status !== "reserved" || !this.matches(result.reservation)) throw new Error();
        this.reservation = result.reservation;
        await this.persist();
      }
      const reservation = this.reservation;
      const call = async (action: "reconcile" | "finalize") => {
        phase("reconciling");
        const result = await deps.call({
          action,
          reservationId: reservation.id,
          operationId: reservation.operation_id,
        });
        assertCurrent();
        return result;
      };
      let result: UploadResult;
      if (this.file) {
        result = await uploadNativeOriginal(this.file, reservation, {
          storage: deps.storage,
          reconcile: () => call("reconcile"),
          finalize: () => call("finalize"),
          beforeUpload: () => phase("uploading"),
          ...(options.resumeExpired
            ? {
                resume: async () => {
                  // Persist the nonce before the only request that may issue admission.
                  // Unknown acknowledgments reuse it; known expiration needs another
                  // explicit invocation and a new nonce, retaining every old entry.
                  let request = this.resumeRequests.at(-1);
                  if (
                    !request ||
                    (request.permit && Date.parse(request.permit.expires_at) <= Date.now())
                  ) {
                    request = { request_id: crypto.randomUUID() };
                    this.resumeRequests.push(request);
                  }
                  await this.persist();
                  phase("reconciling");
                  const resumed = await deps.call({
                    action: "resume",
                    reservationId: reservation.id,
                    operationId: reservation.operation_id,
                    requestId: request.request_id,
                  });
                  assertCurrent();
                  if (resumed.status === "resumable" || resumed.status === "resume_expired") {
                    if (
                      !this.matches(resumed.reservation) ||
                      resumed.permit.reservation_id !== reservation.id ||
                      resumed.permit.request_id !== request.request_id ||
                      (request.permit &&
                        JSON.stringify(request.permit) !== JSON.stringify(resumed.permit))
                    )
                      throw new Error();
                    request.permit = resumed.permit;
                    await this.persist(); // no upload if durable permit history fails
                  }
                  return resumed;
                },
              }
            : {}),
        });
      } else {
        result = await call("reconcile");
        if (result.status === "matched" && this.matches(result.reservation))
          result = await call("finalize");
      }
      assertCurrent();
      if (result.status === "deleted") {
        this.emit({
          phase: "deleted",
          filename: this.file?.name,
          message: "この写真のサーバー同期は終了しています。端末の原本は保持されています。",
        });
        return;
      }
      if (result.status === "expired" || result.status === "resume_expired") {
        this.emit({
          phase: "unavailable",
          filename: this.file?.name,
          message:
            "予約期限が切れ、原本の正式登録を確認できません。送信は保留しています。同じ操作の再照合は可能です。原本と操作履歴を保管してください。",
        });
        return;
      }
      if (result.status !== "finalized") throw new Error();
      const receipt = result.receipt;
      if (
        receipt.reservation_id !== reservation.id ||
        receipt.operation_id !== this.intent.operationId ||
        receipt.verified_sha256 !== this.intent.sha256 ||
        receipt.verified_size_bytes !== this.intent.size ||
        receipt.verified_mime_type !== this.intent.mime
      )
        throw new Error();
      // Cleanup failure must not erase a verified receipt or invite a new upload.
      try {
        await this.journal?.write(null);
      } catch {
        /* same operation remains recoverable */
      }
      this.file = undefined;
      this.original = undefined;
      this.emit({ phase: "finalized", receipt });
    } catch (error) {
      try {
        assertCurrent();
      } catch {
        return;
      }
      const refused = error instanceof Error && error.name === "MediaUnavailable";
      this.emit({
        phase: refused ? "unavailable" : "uncertain",
        filename: this.file?.name,
        message: refused
          ? "登録が拒否されたか、現在利用できません。原本を保管してください。"
          : "保存結果を確認できません。同じ操作を再照合してください。原本は確定まで保管してください。",
      });
    } finally {
      this.busy = false;
    }
  }
}
