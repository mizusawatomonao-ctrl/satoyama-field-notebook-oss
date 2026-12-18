"use client";

import Link from "next/link";
import { LocalOriginalCleanup } from "./local-original-cleanup";
import { useCallback, useEffect, useRef, useState } from "react";
import { buttonClass, secondaryButtonClass } from "@/components/ui";
import { NamespaceTransportError } from "@/lib/auth/availability";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import {
  CustodyRetryableError,
  downloadFile,
  individualLimit,
  manifestTargets,
  metadataReview,
  preparationHolds,
  readBack,
  readInventory,
  separateCustodyFiles,
  verifyDerivative,
} from "@/lib/media/original-custody/browser";
import {
  backupFileScan,
  backupManifestFiles,
  checkBackupManifests,
  discoverBackupFiles,
  emptyBackup,
  makeBackupManifests,
  readbackState,
  saveAndReadback,
  uncheckedManifests,
  type BackupManifests,
  type BackupResults,
} from "@/lib/media/original-custody/backup";
import {
  custodyHistoryIdentity,
  readCustodyHistory,
  rememberCustodyCheck,
} from "@/lib/media/original-custody/history";
import {
  backupIdentity,
  readBackupSelection,
  storeBackupSelection,
} from "@/lib/media/original-custody/selection-checkpoint";
import {
  CustodyExportError,
  custodyJob,
  sameTarget,
  targetAvailable,
  targetDigest,
  targetExportName,
  targetHistoryKey,
  targetKey,
  targetSize,
  targetSurveys,
  type CustodyInventory,
  type CustodyJob,
  type CustodySurvey,
  type CustodyTarget,
} from "@/lib/media/original-custody/workspace";
import { preservationReminder } from "@/lib/original-vault/custody-inventory";
import {
  localManifestTargets,
  pendingResult,
  readLocalCustodyManifest,
} from "@/lib/original-vault/custody-manifest";
import {
  chooseExportDirectory,
  createExportWriter,
  type DirectoryPickerWindow,
} from "@/lib/original-vault/export-directory";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  CustodyProgress,
  ExternalFileHandoff,
  ExternalReadback,
  formatCustodySize,
  useCustodyBinding,
  type HandoffResult,
} from "./external-custody-files";
import {
  availabilityNotice,
  CustodyTargetList,
  exactSize,
  observationInfo,
  surveyDate,
  surveyName,
  type BackupStatus,
} from "./custody-target-list";

const purposes = {
  save: "写真・動画を保存する",
  backup: "原本をバックアップする",
  capacity: "保存容量を管理する",
};
type Purpose = keyof typeof purposes;
type Props = {
  account: string;
  surveys: CustodySurvey[];
  server: boolean;
  device: boolean;
  rescue: boolean;
  canGenerate: boolean;
  cleanup?: boolean;
};
type Transfer = HandoffResult | "written";
type Handoff = { file: File; id?: string; backup: boolean };
type PendingBackup =
  | { kind: "save"; target: CustodyTarget }
  | { kind: "verify"; files: File[]; checkpoint: ReturnType<typeof backupFileScan> }
  | {
      kind: "folder";
      target: Extract<CustodyTarget, { source: "server" }>;
      writer: Awaited<ReturnType<typeof createExportWriter>>;
    };
const transferLabels: Record<Transfer, string> = {
  written: "保存先のファイルを確認しました",
  shared: "共有が終了しました。保存先でファイルを確認してください",
  download_requested: "保存を要求しました。保存先でファイルを確認してください",
  failed: "保存に失敗しました。再試行できます",
  cancelled: "保存は取り消されたか、利用できる共有先がありません。再試行できます",
  unknown: "保存結果が不明です。再試行する前に保存先を確認してください",
};
const stages = {
  authorization: "現在の本人確認または原本と観察の対応を確認できませんでした。",
  source: "この端末の元ファイルを読み出せませんでした。原本救済を確認してください。",
  bytes: "この端末の元ファイルを原本と照合できませんでした。原本救済を確認してください。",
  file: "原本から保存用のファイルを作成できませんでした。",
  size: "この原本は個別保存の上限を超えています。対応するPCでフォルダーに保存してください。",
};
const holdLabels: Record<string, string> = {
  reference: "公開範囲・別資料からの参照を確認",
  operation: "同期状態を確認",
  sha_missing: "原本の照合情報が不足",
  provenance: "原本の来歴を確認",
  unavailable: "原本の利用可否を確認",
  responsibility: "保管責任・他者利用を確認",
  external: "外部ファイルを確認",
  derivative: "表示用ファイルを確認",
  metadata: "原本由来情報を確認",
};
const sum = (targets: CustodyTarget[]) =>
  targets.reduce((total, target) => total + targetSize(target), 0);
const historyKey = (target: CustodyTarget) =>
  custodyHistoryIdentity(targetHistoryKey(target), targetDigest(target) ?? "", targetSize(target));
const historyScope = (target: CustodyTarget) => (target.source === "server" ? "server" : "vault");

export function UnifiedOriginalCustody(props: Props) {
  const { owner, active, generation, loading, retry } = useCustodyBinding();
  if (!owner)
    return (
      <>
        <p role="status">本人確認が完了すると原本の一覧を利用できます。</p>
        {!loading && retry && (
          <button type="button" className={secondaryButtonClass} onClick={retry}>
            本人確認をやり直す
          </button>
        )}
      </>
    );
  return (
    <Workspace
      key={bindingKey(owner) + ":" + generation + ":" + props.account}
      {...props}
      {...{ owner, active, generation, loading, retry }}
    />
  );
}

function Workspace({
  account,
  surveys,
  server,
  device,
  rescue,
  canGenerate,
  cleanup = false,
  owner,
  active,
  generation,
  loading,
  retry,
}: Props & {
  owner: ActiveNamespace;
  active: boolean;
  generation: number;
  loading: boolean;
  retry?: () => void;
}) {
  const [purpose, setPurpose] = useState<Purpose>("save");
  const [inventory, setInventory] = useState<CustodyInventory>();
  const [selected, setSelected] = useState(new Map<string, CustodyTarget>());
  const [transfers, setTransfers] = useState<Record<string, Transfer>>({});
  const [results, setResults] = useState(emptyBackup);
  const [location, setLocation] = useState("");
  // Location labels from this selection only. Used for save suggestions, never as proof.
  const [earlierMatches, setEarlierMatches] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );
  const [held, setHeld] = useState<ReadonlySet<string>>(new Set());
  const [manifests, setManifests] = useState<BackupManifests>({});
  const [manifestChecks, setManifestChecks] = useState(uncheckedManifests);
  const [managementQueue, setManagementQueue] = useState<File[]>([]);
  const [handoff, setHandoff] = useState<Handoff>();
  const [pendingBackup, setPendingBackup] = useState<PendingBackup>();
  const [phase, setPhase] = useState<"ready" | "recheck" | "paused" | "suspended">("recheck");
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [message, setMessage] = useState("");
  const [responsibility, setResponsibility] = useState(false);
  const [history, setHistory] = useState(() => ({
    server: readCustodyHistory(owner, "server"),
    vault: readCustodyHistory(owner, "vault"),
  }));
  const [pageTime, setPageTime] = useState(0);
  const mounted = useRef(false);
  const currentJob = useRef<AbortController | null>(null);
  const pickerRevision = useRef(0);
  const selectingFolder = useRef(false);
  const restoredSelection = useRef(false);
  const scope = JSON.stringify([account, bindingKey(owner)]);
  const directorySupported =
    typeof window !== "undefined" &&
    typeof (window as DirectoryPickerWindow).showDirectoryPicker === "function";
  const locked = busy || picking || sharing || !active || phase !== "ready";
  const invalidatePicker = useCallback(() => {
    pickerRevision.current++;
    selectingFolder.current = false;
  }, []);

  const clearEvidence = useCallback(() => {
    setPendingBackup(undefined);
    setResults(emptyBackup());
    setEarlierMatches(new Map());
    setHeld(new Set());
    setManifests({});
    setManifestChecks(uncheckedManifests);
    setManagementQueue([]);
    setHandoff(undefined);
  }, []);

  const invalidateDeviceEvidence = useCallback(() => {
    setResults((prior) => ({ ...prior, device: {} }));
    setManifests((prior) => ({ ...prior, device: undefined }));
    setManifestChecks((prior) => ({ ...prior, device: false }));
    setManagementQueue([]);
  }, []);

  const run = useCallback(
    async (
      work: (job: CustodyJob) => Promise<void>,
      { preserveTransfers = false, preserveHandoff = false } = {},
    ) => {
      const token = installationRuntime.capture(owner);
      if (
        !mounted.current ||
        currentJob.current ||
        selectingFolder.current ||
        token?.generation !== generation ||
        !navigator.onLine ||
        document.visibilityState === "hidden"
      )
        return;
      const controller = new AbortController();
      currentJob.current = controller;
      setBusy(true);
      if (!preserveHandoff) setHandoff(undefined);
      setMessage("");
      let release = () => {};
      try {
        release = installationRuntime.registerAbort(token, () => controller.abort());
        const job = custodyJob(token, controller.signal, account);
        job.check();
        await work(job);
        job.check();
      } catch (error) {
        if (!mounted.current || currentJob.current !== controller) return;
        if (
          controller.signal.aborted ||
          !installationRuntime.isCurrent(token) ||
          error instanceof NamespaceTransportError ||
          error instanceof CustodyRetryableError
        ) {
          invalidateDeviceEvidence();
          setPhase((prior) => (prior === "ready" ? "paused" : prior));
          if (!controller.signal.aborted && installationRuntime.isCurrent(token))
            setPhase("paused");
          setMessage("処理を中断しました。保存状況を保持しています。");
        } else {
          clearEvidence();
          setPhase((prior) => (prior === "recheck" ? "ready" : prior));
          if (!preserveTransfers) setTransfers({});
          if (error instanceof CustodyExportError && error.stage === "authorization")
            setInventory(undefined);
          setMessage(
            error instanceof CustodyExportError
              ? stages[error.stage]
              : "処理結果を確認できませんでした。対象と保存先を確認して再試行してください。",
          );
        }
      } finally {
        release();
        if (currentJob.current === controller) {
          currentJob.current = null;
          if (mounted.current) setBusy(false);
        }
      }
    },
    [account, clearEvidence, generation, invalidateDeviceEvidence, owner],
  );

  const refresh = useCallback(
    () =>
      void run(
        async (job) => {
          const next = await job.inventory(
            {
              serverSurveys: server ? surveys.map(({ id }) => id) : [],
              device,
            },
            true,
          );
          const saved =
            !restoredSelection.current && server ? readBackupSelection(scope) : undefined;
          const byKey = new Map(next.targets.map((target) => [targetKey(target), target]));
          if (
            (next.failedSurveys.length && saved) ||
            [...selected.values()].some(
              (target) =>
                target.source === "server" && next.failedSurveys.includes(target.row.survey),
            )
          )
            throw new CustodyRetryableError();
          job.check();
          setInventory(next);
          const retained = new Map(
            [...selected].flatMap(([id, before]) => {
              const after = byKey.get(id);
              return after && sameTarget(before, after) ? [[id, after] as const] : [];
            }),
          );
          if (retained.size !== selected.size) {
            clearEvidence();
            setTransfers((prior) =>
              Object.fromEntries(Object.entries(prior).filter(([id]) => retained.has(id))),
            );
            setResponsibility(false);
            setMessage("現在利用できる原本で選択を更新しました。");
          }
          if (saved) {
            const byIdentity = new Map(
              next.targets.flatMap((target) =>
                target.source === "server" && targetAvailable(target)
                  ? [[backupIdentity(target.row), target] as const]
                  : [],
              ),
            );
            const previousTransfers: Record<string, Transfer> = {};
            const previousLocations = new Map<string, string>();
            for (const target of saved.targets) {
              const fresh = byIdentity.get(target.identity);
              if (!fresh) continue;
              const id = targetKey(fresh);
              retained.set(id, fresh);
              if (target.transfer) previousTransfers[id] = target.transfer;
              if (target.matchedAtLocation) previousLocations.set(id, target.matchedAtLocation);
            }
            if (retained.size) {
              setPurpose("backup");
              setLocation(saved.location);
              setTransfers(previousTransfers);
              setEarlierMatches(previousLocations);
              setMessage(
                "前回の選択を復元しました。必要なファイルを保存先から選んで確認を再開できます。",
              );
            }
          }
          restoredSelection.current = true;
          setSelected(retained);
          setPhase("ready");
          setHistory({
            server: readCustodyHistory(owner, "server"),
            vault: readCustodyHistory(owner, "vault"),
          });
        },
        { preserveHandoff: true },
      ),
    [clearEvidence, device, owner, run, scope, selected, server, surveys],
  );

  useEffect(() => {
    mounted.current = true;
    const stop = installationRuntime.registerLocalAbort({ namespace: owner, generation }, () =>
      storeBackupSelection(scope),
    );
    function invalidate() {
      setPhase("suspended");
      currentJob.current?.abort();
      invalidateDeviceEvidence();
    }
    function updateTime() {
      if (document.visibilityState === "hidden") {
        invalidate();
      } else {
        setPageTime(Date.now());
        setPhase("recheck");
      }
    }
    function online() {
      if (document.visibilityState === "visible") setPhase("recheck");
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) {
        retry?.();
        online();
      }
    }
    window.addEventListener("offline", invalidate);
    window.addEventListener("pagehide", invalidate);
    window.addEventListener("online", online);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", updateTime);
    queueMicrotask(() => {
      if (mounted.current && document.visibilityState === "visible") setPageTime(Date.now());
    });
    return () => {
      mounted.current = false;
      stop();
      invalidatePicker();
      currentJob.current?.abort();
      currentJob.current = null;
      window.removeEventListener("offline", invalidate);
      window.removeEventListener("pagehide", invalidate);
      window.removeEventListener("online", online);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", updateTime);
    };
  }, [generation, invalidateDeviceEvidence, invalidatePicker, owner, retry, scope]);

  useEffect(() => {
    if (!active) {
      currentJob.current?.abort();
      queueMicrotask(() => setPhase((prior) => (prior === "suspended" ? prior : "recheck")));
      return;
    }
    if (phase === "recheck" && !busy && !picking) queueMicrotask(refresh);
  }, [active, busy, phase, picking, refresh]);

  useEffect(() => {
    if (!server || !active || phase !== "ready" || !restoredSelection.current) return;
    storeBackupSelection(
      scope,
      purpose === "backup"
        ? {
            location,
            targets: [...selected.values()].flatMap((target) => {
              if (target.source !== "server") return [];
              const key = targetKey(target);
              const handoff = transfers[key];
              const proof = results.server[target.row.id]?.readback;
              return [
                {
                  identity: backupIdentity(target.row),
                  transfer:
                    handoff === "shared" ||
                    handoff === "download_requested" ||
                    handoff === "unknown"
                      ? handoff
                      : undefined,
                  matchedAtLocation:
                    proof?.state === "match" ? proof.location : earlierMatches.get(key),
                },
              ];
            }),
          }
        : undefined,
    );
  }, [
    active,
    earlierMatches,
    location,
    phase,
    purpose,
    results,
    scope,
    selected,
    server,
    transfers,
  ]);

  const current = () =>
    mounted.current &&
    phase === "ready" &&
    navigator.onLine &&
    document.visibilityState === "visible" &&
    installationRuntime.capture(owner)?.generation === generation;
  const chosen = [...selected.values()];
  const list =
    inventory?.targets.filter(
      (target) => target.source === "device" || target.row.lineage !== "preview_only",
    ) ?? [];
  const isBackup = purpose === "backup";
  const matchedHere = chosen.filter((target) => readbackState(target, results) === "match");
  const earlierLocations = chosen.flatMap((target) => {
    const earlier = earlierMatches.get(targetKey(target));
    return earlier && readbackState(target, results) !== "match" ? [earlier] : [];
  });
  const switchableLocations = [...new Set(earlierLocations)].filter(
    (earlier) => earlier !== location.trim(),
  );
  const deviceConfirmed = new Set(
    manifestChecks.device ? manifests.device?.files.map(({ id }) => id) : [],
  );
  const status = (target: CustodyTarget): BackupStatus => {
    if (target.source === "device" && target.row.availability === "purged") return "purged";
    const proof = readbackState(target, results);
    if (
      !targetAvailable(target) ||
      held.has(targetKey(target)) ||
      proof === "mismatch" ||
      proof === "read_failed"
    )
      return "attention";
    return proof === "match" && (target.source === "server" || deviceConfirmed.has(target.row.id))
      ? "checked"
      : "unchecked";
  };
  const statusText = (target: CustodyTarget) => {
    if (status(target) === "purged") return "この端末のコピーは整理済みです";
    const proof = readbackState(target, results);
    const earlier = earlierMatches.get(targetKey(target));
    const earlierText = earlier ? ` ／ 「${earlier}」での照合履歴あり` : "";
    if (held.has(targetKey(target)))
      return "対応を確認できません。対象とファイルを1件ずつ選び直してください";
    if (proof === "mismatch") return "保存先のファイルが原本と一致しません" + earlierText;
    if (proof === "read_failed") return "保存先のファイルを読み取れません" + earlierText;
    if (status(target) === "checked") return "バックアップ確認済み";
    if (proof === "match") return "原本と一致 ／ 確認用ファイルは未確認";
    if (earlier) return `「${earlier}」での照合履歴あり ／ 現在は未確認`;
    return readHistory(target)?.matchedAt
      ? "バックアップ未確認 ／ 過去の照合履歴あり"
      : "バックアップ未確認";
  };
  const readHistory = (target: CustodyTarget) =>
    history[historyScope(target)].get(historyKey(target));

  function changeBackupLocation(destination: string) {
    const earlier = new Map(earlierMatches);
    const previousLocation = location.trim();
    if (previousLocation)
      for (const target of matchedHere) earlier.set(targetKey(target), previousLocation);
    clearEvidence();
    setEarlierMatches(earlier);
    setLocation(destination);
  }

  function changeSelection(next: Map<string, CustodyTarget>) {
    pickerRevision.current++;
    clearEvidence();
    setResponsibility(false);
    setSelected(next);
    setMessage("");
  }

  function transfer(id: string, outcome: Transfer) {
    setTransfers((prior) => ({ ...prior, [id]: outcome }));
  }

  function startHandoff(next: Handoff) {
    if (next.id && navigator.userActivation?.isActive && current()) {
      try {
        downloadFile(next.file);
        transfer(next.id, "download_requested");
        setMessage(transferLabels.download_requested);
        return;
      } catch {
        setMessage("ブラウザから保存を開始できませんでした。もう一度保存方法を選んでください。");
      }
    } else {
      setMessage("原本を確認しました。保存方法を選んでください。");
    }
    setHandoff(next);
  }

  function saveOne(target: CustodyTarget) {
    void run(
      async (job) => {
        const id = targetKey(target);
        if (isBackup && target.source === "server") setPendingBackup({ kind: "save", target });
        setMessage("原本を読み取って確認しています。");
        try {
          const fresh = (await job.currentTargets([target]))[0];
          if (!fresh) throw new CustodyExportError("authorization");
          const file = await job.file(fresh);
          job.check();
          startHandoff({ file, id, backup: isBackup });
          setPendingBackup(undefined);
        } catch (error) {
          job.check();
          if (
            isBackup &&
            target.source === "server" &&
            (error instanceof CustodyRetryableError || error instanceof NamespaceTransportError)
          )
            throw error;
          transfer(id, "failed");
          setMessage(
            error instanceof CustodyExportError
              ? stages[error.stage]
              : "原本を取得できませんでした。",
          );
          if (!(error instanceof CustodyExportError) || error.stage === "authorization")
            clearEvidence();
        }
      },
      { preserveTransfers: true },
    );
  }

  function historyFrom(targets: CustodyTarget[], next: BackupResults) {
    const updated = { ...history };
    for (const target of targets) {
      const state = readbackState(target, next);
      if (state !== "match" && state !== "mismatch" && state !== "read_failed") continue;
      const scope = historyScope(target);
      const proof = target.source === "server" ? next.server[target.row.id]?.readback : undefined;
      const checkedAt =
        target.source === "device"
          ? next.device[target.row.id]?.checkedAt
          : proof?.state === "match"
            ? proof.checkedAt
            : null;
      updated[scope] = rememberCustodyCheck(
        owner,
        scope,
        historyKey(target),
        state,
        checkedAt ?? new Date().toISOString(),
      );
    }
    setHistory(updated);
  }

  async function requireTargets(job: CustodyJob, targets: CustodyTarget[]) {
    const fresh = await job.currentTargets(targets);
    if (fresh.length !== targets.length) throw new CustodyExportError("authorization");
    return fresh;
  }

  async function saveFolder(targets: CustodyTarget[]) {
    if (currentJob.current || selectingFolder.current || !current() || !targets.length) return;
    const revision = ++pickerRevision.current;
    selectingFolder.current = true;
    setPicking(true);
    setHandoff(undefined);
    let parent: FileSystemDirectoryHandle;
    try {
      // The click must reach the picker before authorization or any other await.
      parent = await chooseExportDirectory();
    } catch (error) {
      if (revision === pickerRevision.current)
        setMessage(
          error instanceof DOMException && error.name === "AbortError"
            ? "フォルダーの選択を取り消しました。"
            : "フォルダーを開けません。ファイルごとの保存も使えます。",
        );
      return;
    } finally {
      if (revision === pickerRevision.current) {
        selectingFolder.current = false;
        setPicking(false);
      }
    }
    if (revision !== pickerRevision.current) return;
    await run(
      async (job) => {
        const fresh = await requireTargets(job, targets);
        const writer = await createExportWriter(parent, job.check);
        const batch = emptyBackup();
        const issues = new Set<string>();
        let matched = 0;
        if (isBackup) changeBackupLocation(writer.directoryName);
        else clearEvidence();
        for (const [index, target] of fresh.entries()) {
          const key = targetKey(target);
          const id = target.row.id;
          let attempted = false;
          setMessage(`${index + 1} / ${fresh.length} 件を保存・確認しています。`);
          if (isBackup && target.source === "server")
            setPendingBackup({ kind: "folder", target, writer });
          try {
            const { state, serverReadback, externalName } = await saveAndReadback(
              job,
              writer,
              target,
              isBackup,
              () => {
                attempted = true;
                transfer(key, "unknown");
              },
            );
            const confirmed = state === "match";
            if (confirmed) matched++;
            transfer(key, confirmed ? "written" : "unknown");
            if (target.source === "server" && serverReadback) {
              await job.requireCurrent(target);
              batch.server[id] = { transfer: "written", readback: serverReadback };
              // Each completed B readback survives an interruption later in the batch.
              setResults((prior) => ({
                ...prior,
                server: { ...prior.server, [id]: batch.server[id] },
              }));
              historyFrom([target], batch);
              setPendingBackup(undefined);
            } else if (
              isBackup &&
              target.source === "device" &&
              (state === "match" || state === "mismatch" || state === "read_failed")
            ) {
              batch.device[id] = {
                ...pendingResult,
                source: "verified",
                transfer: "written",
                readback: state,
                checkedAt: new Date().toISOString(),
                externalFilename: confirmed ? externalName : null,
              };
            }
          } catch (error) {
            job.check();
            if (error instanceof CustodyExportError && error.stage === "authorization") throw error;
            if (
              isBackup &&
              target.source === "server" &&
              (error instanceof CustodyRetryableError || error instanceof NamespaceTransportError)
            )
              throw error;
            transfer(key, attempted ? "unknown" : "failed");
            issues.add(key);
            setPendingBackup(undefined);
          }
        }
        await requireTargets(job, fresh);
        if (isBackup) {
          const next = makeBackupManifests(fresh, batch, writer.directoryName);
          const files: File[] = [];
          for (const { file } of backupManifestFiles(next)) {
            await writer(file.name, file, job.check);
            files.push(await writer.read(file.name, job.check));
          }
          const checks = await checkBackupManifests(job, fresh, files, next, batch);
          for (const target of fresh)
            if (target.source === "device") await job.confirmLocal(target.row.original!);
          await requireTargets(job, fresh);
          setResults(batch);
          setHeld(issues);
          setManifests(next);
          setManifestChecks(checks.checked);
          historyFrom(fresh, batch);
          setMessage(
            `保存先で ${matched} / ${fresh.length} 件を確認しました。` +
              (checks.rejected
                ? "確認用ファイルの読戻しに失敗しました。"
                : "確認用ファイルも保存先から読み戻しました。") +
              (matchedHere.length ? "照合済みの原本は再保存していません。" : ""),
          );
        } else {
          setMessage(
            `${writer.directoryName} に保存した ${matched} / ${fresh.length} 件を確認しました。`,
          );
        }
      },
      { preserveTransfers: true },
    );
  }

  function resumeFolderReadback({ target, writer }: Extract<PendingBackup, { kind: "folder" }>) {
    void run(
      async (job) => {
        await job.requireCurrent(target);
        const external = await writer.read(targetExportName(target), job.check);
        const readback = await readBack(target.row, external, writer.directoryName, job.check);
        await job.requireCurrent(target);
        const next = {
          ...results,
          server: {
            ...results.server,
            [target.row.id]: { ...results.server[target.row.id], readback },
          },
        };
        setResults(next);
        transfer(targetKey(target), readback.state === "match" ? "written" : "unknown");
        historyFrom([target], next);
        setPendingBackup(undefined);
        setMessage(
          readback.state === "match"
            ? "保存先のファイルを確認しました。"
            : "保存先のファイルを確認できませんでした。",
        );
      },
      { preserveTransfers: true },
    );
  }

  function verifyFiles(files: File[], checkpoint = backupFileScan()) {
    if (chosen.some((target) => target.source === "server"))
      setPendingBackup({ kind: "verify", files, checkpoint });
    if (!current()) return;
    void run(async (job) => {
      setManifestChecks(uncheckedManifests);
      const fresh = await requireTargets(job, chosen);
      const { originals, management } = separateCustodyFiles(files);
      const next = await discoverBackupFiles(
        job,
        fresh,
        originals,
        location,
        results,
        (index, count) => setMessage(`手元のファイルを確認中 ${index} / ${count} 件`),
        checkpoint,
      );
      const checks = await checkBackupManifests(
        job,
        fresh,
        management,
        manifests,
        next.results,
        location.trim(),
      );
      for (const target of fresh) {
        if (target.source !== "device" || readbackState(target, next.results) !== "match") continue;
        await job.confirmLocal(target.row.original!);
      }
      await requireTargets(job, fresh);
      setResults(next.results);
      setHeld(next.held);
      setManifestChecks(checks.checked);
      if (checks.localManifest && !manifests.device)
        setManifests({ ...manifests, device: checks.localManifest });
      historyFrom(fresh, next.results);
      setPendingBackup(undefined);
      const count = fresh.filter(
        (target) => readbackState(target, next.results) === "match",
      ).length;
      setMessage(
        `${count} / ${fresh.length} 件が原本と一致しました。` +
          (count < fresh.length ? "未確認分と対応を保留したファイルを確認してください。" : "") +
          (checks.rejected
            ? "確認用ファイルが一致しません。今回の確認用ファイルを選び直してください。"
            : "") +
          (checks.checked.device ? "端末原本の確認用ファイルも一致しました。" : "") +
          (checks.checked.server ? "サーバー原本の確認用ファイルも一致しました。" : ""),
      );
    });
  }

  function saveManagementFiles() {
    void run(async (job) => {
      const fresh = await requireTargets(job, matchedHere);
      for (const target of fresh)
        if (target.source === "device") await job.confirmLocal(target.row.original!);
      job.check();
      const next = makeBackupManifests(fresh, results, location.trim());
      const [first, ...pending] = backupManifestFiles(next);
      setManifests(next);
      setManifestChecks(uncheckedManifests);
      setManagementQueue(pending.map(({ file }) => file));
      setHandoff({ file: first.file, backup: true });
      setMessage("確認用ファイルを原本と同じ非公開の保存場所に保存してください。");
    });
  }

  function resume(file: File) {
    void run(async (job) => {
      const current = await job.inventory(
        { device, serverSurveys: server ? surveys.map(({ id }) => id) : [] },
        false,
      );
      if (current.deviceUnavailable || current.failedSurveys.length)
        throw new CustodyExportError("authorization");
      let keys: string[];
      try {
        if (!device) throw new Error();
        const manifest = await readLocalCustodyManifest(file);
        const local = current.targets.flatMap((target) =>
          target.source === "device" && target.row.original ? [target.row.original] : [],
        );
        keys = localManifestTargets(manifest, local).map((id) => "device:" + id);
        for (const original of local.filter(({ id }) => keys.includes("device:" + id)))
          await job.confirmLocal(original);
        setLocation(manifest.location);
      } catch {
        const remote = current.targets.flatMap((target) =>
          target.source === "server" ? [target.row] : [],
        );
        keys = (await manifestTargets(file, remote)).map((id) => "server:" + id);
        setLocation("");
      }
      job.check();
      changeSelection(
        new Map(
          current.targets
            .filter((target) => keys.includes(targetKey(target)))
            .map((target) => [targetKey(target), target]),
        ),
      );
      setMessage("対象を選び直しました。保存先からファイルを選んで確認してください。");
    });
  }

  function reviewServer(generate: boolean) {
    void run(async (job) => {
      const fresh = await requireTargets(job, chosen);
      const batch = { ...results.server };
      await job.native(async (context) => {
        for (const target of fresh) {
          if (target.source !== "server") continue;
          let row = target.row;
          if (
            generate &&
            canGenerate &&
            targetAvailable(target) &&
            row.lineage === "native" &&
            !row.derivatives.length
          ) {
            const response = await fetch(`/api/media/${row.id}/thumbnail`, {
              method: "POST",
              headers: await context.headers(),
              cache: "no-store",
              redirect: "error",
              signal: AbortSignal.any([context.signal, AbortSignal.timeout(30_000)]),
            });
            await response.body?.cancel();
            if (!response.ok) {
              batch[row.id] = { ...batch[row.id], derivative: "failed" };
              continue;
            }
            const latest = (await readInventory(context, account, row.survey)).find(
              ({ id }) => id === row.id,
            );
            if (!latest || !sameTarget(target, { source: "server", row: latest }))
              throw new CustodyExportError("authorization");
            row = latest;
            setInventory(
              (prior) =>
                prior && {
                  ...prior,
                  targets: prior.targets.map((item) =>
                    targetKey(item) === targetKey(target) ? { source: "server", row } : item,
                  ),
                },
            );
          }
          batch[row.id] = { ...batch[row.id], derivative: await verifyDerivative(context, row) };
        }
      });
      setResults({ ...results, server: batch });
      setManifests({ ...manifests, server: undefined });
      setManifestChecks({ ...manifestChecks, server: false });
      setManagementQueue([]);
      setMessage("表示用ファイルの確認結果を更新しました。");
    });
  }

  const needsSave = chosen.filter(
    (target) =>
      !held.has(targetKey(target)) &&
      (!isBackup ||
        (readbackState(target, results) !== "match" && !earlierMatches.has(targetKey(target)))),
  );
  const next = needsSave.find((target) => !transfers[targetKey(target)]);
  const pendingFolder = isBackup
    ? needsSave
    : chosen.filter((target) => transfers[targetKey(target)] !== "written");
  const canResumeBackup =
    pendingBackup &&
    (pendingBackup.kind !== "folder" ||
      pendingBackup.writer.hasClosed(targetExportName(pendingBackup.target)));
  const showManagement =
    isBackup &&
    !!matchedHere.length &&
    !!location.trim() &&
    matchedHere.length + earlierLocations.length === chosen.length &&
    matchedHere.some(
      (target) =>
        !manifestChecks[target.source] ||
        !manifests[target.source]?.files.some(({ id }) => id === target.row.id),
    );
  const unavailable = list.filter((target) => status(target) === "attention");
  const totalBytes = sum(chosen);

  const workspace = (
    <div
      className="space-y-4"
      hidden={!active || phase !== "ready"}
      data-testid="unified-original-custody"
    >
      <nav className="flex flex-wrap gap-2" aria-label="原本の保全・容量管理">
        {(Object.keys(purposes) as Purpose[]).map((item) => (
          <button
            key={item}
            type="button"
            className={item === purpose ? buttonClass : secondaryButtonClass}
            aria-pressed={item === purpose}
            disabled={locked}
            onClick={() => {
              setPurpose(item);
              setHandoff(undefined);
              setMessage("");
            }}
          >
            {purposes[item]}
          </button>
        ))}
      </nav>
      <section aria-label={purposes[purpose]} className="space-y-4">
        {inventory?.failedSurveys.length ? (
          <p role="alert">一部の調査でサーバー原本を確認できません。</p>
        ) : null}
        {inventory?.deviceUnavailable && (
          <p role="alert">端末の原本を確認できません。既存の原本救済を確認してください。</p>
        )}
        {inventory?.observationsUnavailable && (
          <p role="alert">一部の観察名・観察日時を確認できません。</p>
        )}
        <CustodyProgress
          message={message}
          busy={busy}
          onCancel={() => currentJob.current?.abort()}
        />
        {(!inventory ||
          !!inventory.failedSurveys.length ||
          inventory.deviceUnavailable ||
          inventory.observationsUnavailable) &&
          !busy && (
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={locked}
              onClick={refresh}
            >
              一覧を確認し直す
            </button>
          )}
        {purpose === "capacity" && inventory && (
          <>
            <LocalOriginalCleanup
              owner={owner}
              account={account}
              enabled={cleanup}
              active={!locked}
              refresh={refresh}
              rows={list.flatMap((target) => (target.source === "device" ? [target.row] : []))}
            />
            <dl className="grid grid-cols-[1fr_auto] gap-2 rounded-lg border border-current/15 p-3">
              {(["server", "device"] as const)
                .filter((source) => (source === "server" ? server : device))
                .map((source) => {
                  const failed =
                    source === "device"
                      ? inventory.deviceUnavailable
                      : surveys.length > 0 && inventory.failedSurveys.length === surveys.length;
                  const present = list.filter(
                    (target) =>
                      target.source === source &&
                      target.row.availability ===
                        (source === "server" ? "catalog_present" : "present"),
                  );
                  return (
                    <div key={source} className="contents">
                      <dt>{source === "server" ? "サーバーの原本" : "この端末の原本"}</dt>
                      {failed ? (
                        <dd>確認できません</dd>
                      ) : (
                        <dd>
                          {source === "server" &&
                            !!inventory.failedSurveys.length &&
                            "確認できた範囲 "}
                          {present.length}件 ／{" "}
                          <span title={exactSize(sum(present))}>
                            {formatCustodySize(sum(present))}
                          </span>
                        </dd>
                      )}
                    </div>
                  );
                })}
              <dt>バックアップ確認済み</dt>
              <dd>{list.filter((target) => status(target) === "checked").length}件</dd>
              <dt>未確認</dt>
              <dd>{list.filter((target) => status(target) === "unchecked").length}件</dd>
              <dt>要確認・不一致</dt>
              <dd>{unavailable.length}件</dd>
            </dl>
            <details className="text-sm">
              <summary className="cursor-pointer">調査別の容量と過去の照合履歴</summary>
              {(["server", "device"] as const)
                .filter((source) =>
                  source === "server"
                    ? server && (!surveys.length || inventory.failedSurveys.length < surveys.length)
                    : device && !inventory.deviceUnavailable,
                )
                .map((source) => (
                  <p key={source}>
                    {source === "server" ? "サーバーの原本" : "この端末の原本"} ／{" "}
                    {exactSize(
                      sum(
                        list.filter(
                          (target) =>
                            target.source === source &&
                            target.row.availability ===
                              (source === "server" ? "catalog_present" : "present"),
                        ),
                      ),
                    )}
                  </p>
                ))}
              <ul>
                {surveys.map((survey) => {
                  const group = list.filter((target) => targetSurveys(target).includes(survey.id));
                  return (
                    <li key={survey.id}>
                      {surveyName(survey)} ／ {surveyDate(survey)} ／ {group.length}件 ／{" "}
                      {exactSize(sum(group))} ／ 過去の照合{" "}
                      {group.filter((target) => readHistory(target)?.matchedAt).length}件
                    </li>
                  );
                })}
              </ul>
            </details>
            {surveys.map((survey) => {
              const needsReminder = list.some(
                (target) =>
                  target.source === "device" &&
                  targetSurveys(target).includes(survey.id) &&
                  readHistory(target)?.outcome !== "match",
              );
              const reminder =
                needsReminder && preservationReminder(survey.ended_at ?? null, pageTime);
              return (
                reminder && (
                  <p key={survey.id}>
                    {surveyName(survey)} ／ {surveyDate(survey)} ／{" "}
                    {
                      {
                        ended: "調査が終了しました。原本のバックアップを確認してください。",
                        recommended: "調査終了から3日以上。バックアップをおすすめします。",
                        priority: "調査終了から7日以上。優先してバックアップしてください。",
                      }[reminder]
                    }
                  </p>
                )
              );
            })}
            {!!unavailable.length && (
              <ul className="list-disc ps-5">
                {unavailable.map((target) => (
                  <li key={targetKey(target)}>
                    {observationInfo(target, inventory.observations).label} ／{" "}
                    {availabilityNotice(target) || statusText(target)}
                  </li>
                ))}
              </ul>
            )}
            <button
              type="button"
              className={buttonClass}
              disabled={locked}
              onClick={() => setPurpose("backup")}
            >
              原本のバックアップへ
            </button>
          </>
        )}
        {purpose !== "capacity" && inventory && (
          <>
            <p>
              選択 {chosen.length}件 ／{" "}
              <span title={exactSize(totalBytes)}>{formatCustodySize(totalBytes)}</span>
            </p>
            {isBackup && (
              <>
                <p className="text-sm">
                  原本を選び、手元にあるファイルを確認してください。不足分だけを保存できます。
                </p>
                {!!earlierLocations.length && (
                  <div className="space-y-2 rounded-lg border border-current/15 p-3 text-sm">
                    <p>
                      確認中の保存場所「{location.trim() || "未入力"}」で原本と一致{" "}
                      {matchedHere.length}件 ／ 以前の保存場所で照合履歴 {earlierLocations.length}件
                    </p>
                    <p>
                      照合履歴のあるファイルを現在の保全確認に使う場合は、保存先から選び直してください。
                    </p>
                    {switchableLocations.map((earlier) => (
                      <button
                        key={earlier}
                        type="button"
                        className={secondaryButtonClass}
                        disabled={locked}
                        onClick={() => {
                          changeBackupLocation(earlier);
                          setMessage(`「${earlier}」から原本を選び直してください。`);
                        }}
                      >
                        「{earlier}」の確認に切り替える
                      </button>
                    ))}
                  </div>
                )}
                <ExternalReadback
                  includeManifest={!!manifests.device || !!manifests.server}
                  disabled={locked || !chosen.length}
                  location={location}
                  onLocation={changeBackupLocation}
                  onFiles={verifyFiles}
                  onCancel={() => setMessage("ファイル選択を取り消しました。")}
                />
                {canResumeBackup && !busy && (
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={locked}
                    onClick={() => {
                      if (pendingBackup.kind === "verify")
                        verifyFiles(pendingBackup.files, pendingBackup.checkpoint);
                      else if (pendingBackup.kind === "folder") resumeFolderReadback(pendingBackup);
                      else saveOne(pendingBackup.target);
                    }}
                  >
                    {pendingBackup.kind === "save" ? "原本の取得を再開" : "ファイルの照合を再開"}
                  </button>
                )}
              </>
            )}
            <div className="flex flex-wrap gap-2">
              {directorySupported && !!pendingFolder.length && (
                <button
                  type="button"
                  className={buttonClass}
                  disabled={locked}
                  onClick={() => void saveFolder(pendingFolder)}
                >
                  {isBackup ? "不足分の保存先フォルダーを選ぶ" : "保存先フォルダーを選ぶ"}
                </button>
              )}
              {!handoff && next && (
                <button
                  type="button"
                  className={directorySupported ? secondaryButtonClass : buttonClass}
                  disabled={locked}
                  onClick={() => saveOne(next)}
                >
                  {chosen.length === 1
                    ? "選んだ写真・動画を保存する"
                    : isBackup
                      ? "不足分を1件ずつ保存する"
                      : "選んだ写真・動画を1件ずつ保存する"}
                </button>
              )}
              {showManagement && !handoff && !managementQueue.length && (
                <button
                  type="button"
                  className={buttonClass}
                  disabled={locked}
                  onClick={saveManagementFiles}
                >
                  {earlierLocations.length
                    ? `一致した${matchedHere.length}件の確認用ファイルを保存する`
                    : "バックアップ確認用ファイルを保存する"}
                </button>
              )}
              {!handoff && !!managementQueue.length && (
                <button
                  type="button"
                  className={buttonClass}
                  disabled={locked}
                  onClick={() => {
                    setHandoff({ file: managementQueue[0], backup: true });
                    setManagementQueue(managementQueue.slice(1));
                  }}
                >
                  次の確認用ファイルを保存する
                </button>
              )}
            </div>
            {isBackup && !directorySupported && (
              <p className="text-sm">
                保存した原本は、保存先で開けることを確認し、ここから選び直してください。
              </p>
            )}
            {handoff && (
              <ExternalFileHandoff
                file={handoff.file}
                disabled={locked}
                current={current}
                externalProof={handoff.backup}
                shareAllowed={!!handoff.id && handoff.file.size <= individualLimit}
                onShareStart={() => {
                  setSharing(true);
                  if (handoff.id) transfer(handoff.id, "unknown");
                }}
                onResult={(outcome) => {
                  setSharing(false);
                  if (handoff.id) transfer(handoff.id, outcome);
                  setMessage(transferLabels[outcome]);
                  if (outcome !== "failed" && outcome !== "cancelled") setHandoff(undefined);
                }}
                onCancel={() => {
                  if (handoff.id) transfer(handoff.id, "cancelled");
                  setHandoff(undefined);
                  setMessage("保存を取り消しました。");
                }}
              />
            )}
            <CustodyTargetList
              targets={list}
              surveys={surveys}
              observations={inventory.observations}
              selected={selected}
              disabled={locked || !!handoff}
              onSelection={changeSelection}
              status={status}
              statusText={statusText}
              transferText={(target) => {
                const outcome = transfers[targetKey(target)];
                if (
                  isBackup &&
                  outcome === "written" &&
                  earlierMatches.has(targetKey(target)) &&
                  readbackState(target, results) !== "match"
                )
                  return undefined;
                return outcome && transferLabels[outcome];
              }}
              onRetry={saveOne}
              onSaveFolder={
                directorySupported && !isBackup ? (target) => void saveFolder([target]) : undefined
              }
              canRetry={(target) => {
                const outcome = transfers[targetKey(target)];
                return (
                  !!outcome &&
                  outcome !== "written" &&
                  (!isBackup || needsSave.some((item) => targetKey(item) === targetKey(target)))
                );
              }}
            />
            {isBackup && (
              <details className="space-y-2 text-sm">
                <summary className="cursor-pointer">途中から再開・バックアップの詳細</summary>
                <label className="block">
                  保存済みの確認用ファイルから対象を選ぶ
                  <input
                    type="file"
                    accept=".json,application/json"
                    className="block"
                    disabled={locked}
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = "";
                      if (file) resume(file);
                    }}
                  />
                </label>
                <p>
                  確認用ファイルには観察の情報が含まれます。本人が管理する非公開の場所で保管してください。
                </p>
                {chosen.some((target) => target.source === "server") && (
                  <>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        className={secondaryButtonClass}
                        disabled={locked}
                        onClick={() => reviewServer(false)}
                      >
                        表示用ファイルを確認する
                      </button>
                      {canGenerate && (
                        <button
                          type="button"
                          className={secondaryButtonClass}
                          disabled={locked}
                          onClick={() => reviewServer(true)}
                        >
                          表示用ファイルの不足分を補う
                        </button>
                      )}
                    </div>
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        checked={responsibility}
                        disabled={locked}
                        onChange={(event) => setResponsibility(event.target.checked)}
                      />
                      選択したサーバー原本に団体の保管義務・科学的採用・他者利用がないことを確認しました。
                    </label>
                    <button
                      type="button"
                      className={secondaryButtonClass}
                      disabled={locked}
                      onClick={() =>
                        void run(async (job) => {
                          const fresh = await requireTargets(job, chosen);
                          const updated = { ...results.server };
                          for (const target of fresh)
                            if (target.source === "server")
                              updated[target.row.id] = {
                                ...updated[target.row.id],
                                responsibilityChecked: responsibility,
                              };
                          setResults({ ...results, server: updated });
                          setManifestChecks({ ...manifestChecks, server: false });
                          setManifests({ ...manifests, server: undefined });
                          setManagementQueue([]);
                          setMessage("保管責任の確認結果を記録しました。");
                        })
                      }
                    >
                      保管責任の確認結果を反映する
                    </button>
                    <ul>
                      {chosen.flatMap((target) => {
                        if (target.source !== "server") return [];
                        const proof = results.server[target.row.id];
                        const holds = preparationHolds(target.row, proof);
                        return (
                          <li key={targetKey(target)}>
                            {observationInfo(target, inventory.observations).label} ／{" "}
                            {holds.length
                              ? holds.map((hold) => holdLabels[hold]).join("、")
                              : "保全に必要な資料を確認済み"}
                            {typeof proof?.derivative === "object" && " ／ 表示用ファイル確認済み"}
                            {metadataReview(target.row, proof?.readback).state === "failed" &&
                              " ／ 原本由来情報を読み取れません"}
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </details>
            )}
          </>
        )}
      </section>
      {device && (
        <Link href={rescue ? "/my/photos" : "/"} prefetch={false} className={secondaryButtonClass}>
          既存の原本救済へ
        </Link>
      )}
    </div>
  );
  return (
    <>
      {(!active || phase !== "ready") && (
        <div className="space-y-2">
          <p role="status">
            {loading || busy
              ? "本人と原本の利用可否を確認しています。"
              : "原本の保全を一時停止しています。通信と本人確認が戻ると続きから作業できます。"}
          </p>
          {!loading && !busy && (
            <button
              type="button"
              className={buttonClass}
              onClick={() => {
                retry?.();
                setPhase("recheck");
              }}
            >
              本人確認して保全を再開
            </button>
          )}
        </div>
      )}
      {workspace}
    </>
  );
}
