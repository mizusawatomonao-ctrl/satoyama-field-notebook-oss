"use client";

import { useEffect, useRef, useState } from "react";
import { secondaryButtonClass } from "@/components/ui";
import { installationRuntime } from "@/lib/installation/runtime";
import {
  cancelOriginalCleanup,
  checkCleanupFiles,
  finishOriginalCleanup,
  inspectOriginalCleanup,
  prepareOriginalCleanup,
} from "@/lib/original-vault/cleanup";
import type { LocalCustodyRow } from "@/lib/original-vault/custody-inventory";
import type { ActiveNamespace } from "@/lib/queue/db";
import { formatCustodySize } from "./external-custody-files";

export function LocalOriginalCleanup({
  owner,
  account,
  enabled,
  active,
  rows,
  refresh,
}: {
  owner: ActiveNamespace;
  account: string;
  enabled: boolean;
  active: boolean;
  rows: LocalCustodyRow[];
  refresh: () => void;
}) {
  const [target, setTarget] = useState("");
  const [operation, setOperation] = useState<string>();
  const [proof, setProof] = useState<Awaited<ReturnType<typeof checkCleanupFiles>>>();
  const [manifest, setManifest] = useState<File>();
  const [original, setOriginal] = useState<File>();
  const [busy, setBusy] = useState(false);
  const [responsible, setResponsible] = useState(false);
  const [status, setStatus] = useState("");
  const working = useRef<AbortController | null>(null);
  const selected = rows.find((row) => row.id === target);
  const prepared =
    operation ?? (selected?.cleanup?.phase === "prepared" ? selected.cleanup.operation : undefined);

  useEffect(() => {
    function interrupt() {
      working.current?.abort();
      setProof(undefined);
      setManifest(undefined);
      setOriginal(undefined);
      setResponsible(false);
    }
    function visibility() {
      if (document.visibilityState === "hidden") interrupt();
    }
    window.addEventListener("offline", interrupt);
    window.addEventListener("pagehide", interrupt);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      working.current?.abort();
      window.removeEventListener("offline", interrupt);
      window.removeEventListener("pagehide", interrupt);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);

  const eligible = rows.filter(
    (row) =>
      row.cleanup?.phase === "prepared" ||
      (enabled &&
        row.availability === "present" &&
        row.state === "finalized" &&
        row.original?.associations.length === 1 &&
        row.original.associations[0].receipt.kind === "original" &&
        row.original.associations[0].links.length === 1),
  );
  if (!enabled && !eligible.length) return null;

  async function run(action: "prepare" | "check" | "finish" | "inspect" | "cancel") {
    if (working.current || !active || !selected) return;
    const token = installationRuntime.capture(owner);
    if (!token) return;
    const controller = new AbortController();
    working.current = controller;
    setBusy(true);
    setStatus("");
    const stop = installationRuntime.registerAbort(token, () => controller.abort());
    try {
      if (action === "prepare" && enabled && selected.original) {
        setOperation(
          await prepareOriginalCleanup(owner, token, account, selected.original, controller.signal),
        );
        setStatus("整理を準備しました。外部保管先から確認用ファイルと原本を選んでください。");
      } else if (
        action === "check" &&
        enabled &&
        selected.original &&
        manifest &&
        original &&
        prepared
      ) {
        setProof(
          await checkCleanupFiles(
            token,
            account,
            selected.original,
            prepared,
            manifest,
            original,
            controller.signal,
          ),
        );
      } else if (action === "finish" && enabled && proof && responsible) {
        setProof(undefined);
        const terminal = await finishOriginalCleanup(proof, controller.signal);
        if (terminal?.phase !== "purged") throw new Error();
        setOperation(undefined);
        setTarget("");
        setManifest(undefined);
        setOriginal(undefined);
        setStatus("この端末の原本コピーを整理しました。");
        refresh();
      } else if (action === "inspect") {
        const terminal = await inspectOriginalCleanup(owner, token, selected.id, prepared);
        setStatus(
          terminal?.phase === "purged"
            ? "この端末の原本コピーは整理済みです。"
            : terminal?.phase === "prepared"
              ? "準備中です。外部保管先を照合し直すか、準備を取り消せます。"
              : "この対象の整理は確定していません。",
        );
        if (terminal?.phase === "purged") {
          setOperation(undefined);
          setTarget("");
          refresh();
        } else if (terminal?.phase === "prepared") setOperation(terminal.operation_id);
      } else if (action === "cancel" && prepared) {
        await cancelOriginalCleanup(owner, token, selected.id, prepared);
        setOperation(undefined);
        setTarget("");
        setProof(undefined);
        setManifest(undefined);
        setOriginal(undefined);
        setStatus("整理の準備を取り消しました。");
        refresh();
      }
    } catch {
      setProof(undefined);
      setStatus(
        action === "finish"
          ? "結果を確認できません。同じ操作の結果を確認してください。"
          : "処理を保留しました。本人確認、表示用ファイル、外部保全と対象の状態を確認してください。",
      );
    } finally {
      stop();
      working.current = null;
      setBusy(false);
    }
  }

  return (
    <section className="space-y-3 rounded-lg border border-current/15 p-3">
      <h2 className="font-medium">この端末の原本コピーを整理</h2>
      <p className="text-sm">
        確認した1件の端末コピーだけを整理します。観察、同期の記録、サーバーの表示物、外部原本は保持されます。
      </p>
      {eligible.length > 0 && (
        <label className="block text-sm">
          整理する原本
          <select
            className="block max-w-full"
            value={target}
            disabled={!active || busy || !!prepared}
            onChange={(event) => {
              setTarget(event.target.value);
              setManifest(undefined);
              setOriginal(undefined);
              setProof(undefined);
              setStatus("");
              setResponsible(false);
            }}
          >
            <option value="">原本を選択</option>
            {eligible.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name ?? "原本"} ／ {formatCustodySize(row.size)}
              </option>
            ))}
          </select>
        </label>
      )}
      {!eligible.length && <p className="text-sm">確認できる整理候補はありません。</p>}
      {selected && !prepared && enabled && (
        <button
          type="button"
          className={secondaryButtonClass}
          disabled={!active || busy}
          onClick={() => void run("prepare")}
        >
          端末コピーの整理を準備
        </button>
      )}
      {selected && prepared && (
        <>
          {enabled && (
            <>
              <div className="grid gap-2 text-sm">
                <label>
                  外部保管先の確認用ファイル{" "}
                  <input
                    type="file"
                    accept=".json,application/json"
                    disabled={!active || busy}
                    onChange={(event) => {
                      setProof(undefined);
                      setManifest(event.target.files?.[0]);
                    }}
                  />
                </label>
                <label>
                  外部保管先の原本{" "}
                  <input
                    type="file"
                    disabled={!active || busy}
                    onChange={(event) => {
                      setProof(undefined);
                      setOriginal(event.target.files?.[0]);
                    }}
                  />
                </label>
              </div>
              {!proof ? (
                <button
                  type="button"
                  className={secondaryButtonClass}
                  disabled={!active || busy || !original || !manifest}
                  onClick={() => void run("check")}
                >
                  外部ファイルを照合
                </button>
              ) : (
                <div className="space-y-2">
                  <p role="status">
                    外部保管先「{proof.location}」と一致しました。整理する原本の論理容量は{" "}
                    {formatCustodySize(proof.size)} です。
                  </p>
                  <label className="block text-sm">
                    <input
                      type="checkbox"
                      checked={responsible}
                      onChange={(event) => setResponsible(event.target.checked)}
                    />{" "}
                    自分が原本の保管を担い、共有・科学上の保管義務や必要な圏外表示がないことを確認しました。
                  </label>
                  <button
                    type="button"
                    className={secondaryButtonClass}
                    disabled={!active || busy || !responsible}
                    onClick={() => void run("finish")}
                  >
                    この端末の原本コピーを整理する
                  </button>
                </div>
              )}
            </>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={!active || busy}
              onClick={() => void run("inspect")}
            >
              同じ操作の結果を確認
            </button>
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={!active || busy}
              onClick={() => void run("cancel")}
            >
              準備を取り消す
            </button>
          </div>
        </>
      )}
      {status && <p role="status">{status}</p>}
    </section>
  );
}
