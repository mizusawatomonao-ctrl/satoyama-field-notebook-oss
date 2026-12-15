"use client";

import { useEffect, useRef, useState } from "react";
import { buttonClass, secondaryButtonClass } from "@/components/ui";
import { bindingKey, installationRuntime } from "@/lib/installation/runtime";
import {
  canShareFiles,
  checkExternalBytes,
  discoverExternalFiles,
  downloadFile,
  individualLimit,
  separateCustodyFiles,
} from "@/lib/media/original-custody/browser";
import { backupManifestFiles } from "@/lib/media/original-custody/backup";
import { readCustodyHistory, rememberCustodyCheck } from "@/lib/media/original-custody/history";
import type { LocalCustodyRow } from "@/lib/original-vault/custody-inventory";
import {
  makeLocalCustodyManifest,
  pendingResult,
  readbackMatchesLocalManifest,
  readLocalCustodyManifest,
  verifyLocalCustodyManifest,
  type LocalCustodyManifest,
  type LocalCustodyResult,
} from "@/lib/original-vault/custody-manifest";
import {
  chooseExportDirectory,
  createExportWriter,
  type DirectoryPickerWindow,
} from "@/lib/original-vault/export-directory";
import {
  homeVaultJob,
  makeMobileVaultArchive,
  mobileVaultBatchBytes,
  nextMobileVaultBatch,
  vaultHistoryKey,
} from "@/lib/original-vault/home-backup";
import type { ActiveNamespace } from "@/lib/queue/db";
import {
  CustodyProgress,
  ExternalReadback,
  formatCustodySize,
  useCustodyBinding,
} from "./external-custody-files";

type Job = ReturnType<typeof homeVaultJob>;
type Writer = Awaited<ReturnType<typeof createExportWriter>>;
type Result = LocalCustodyResult & { location?: string; management?: boolean };
type BackupBatch = { rows: LocalCustodyRow[]; files: File[]; archive?: File };

const rowKey = (row: LocalCustodyRow) => vaultHistoryKey(row.exportSource!);
const stats = (rows: LocalCustodyRow[]) =>
  `${rows.length}件 ／ ${formatCustodySize(rows.reduce((bytes, row) => bytes + row.size, 0))}`;

function manifestResult({ source, transfer, readback, checkedAt, externalFilename }: Result) {
  return { source, transfer, readback, checkedAt, externalFilename };
}

export function HomeVaultCustody({ account }: { account?: string }) {
  const { owner, active, generation, retry } = useCustodyBinding();
  return owner ? (
    <VaultCustody
      key={bindingKey(owner) + ":" + generation + ":" + (account ?? "")}
      owner={owner}
      active={active}
      retry={retry}
      account={account}
    />
  ) : null;
}

function VaultCustody({
  owner,
  active,
  retry,
  account,
}: {
  owner: ActiveNamespace;
  active: boolean;
  retry?: () => void;
  account?: string;
}) {
  const [rows, setRows] = useState<LocalCustodyRow[]>();
  const [results, setResults] = useState<Record<string, Result>>({});
  const [history, setHistory] = useState(() => readCustodyHistory(owner, "vault"));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [location, setLocation] = useState("");
  const [batch, setBatch] = useState<BackupBatch>();
  const [managementFile, setManagementFile] = useState<{
    file: File;
    manifest: LocalCustodyManifest;
  }>();
  const [mobile, setMobile] = useState(false);
  const [folderSelected, setFolderSelected] = useState(false);
  const [mobileQueue, setMobileQueue] = useState<ReadonlySet<string>>(new Set());
  const controller = useRef<AbortController | null>(null);
  const folder = useRef<FileSystemDirectoryHandle>(null);
  const written = useRef(new Map<string, Writer>());
  const manifests = useRef(new Map<string, LocalCustodyManifest>());
  const sharing = useRef(false);
  const pickingFolder = useRef(false);

  useEffect(() => {
    function interrupt() {
      if (!sharing.current && !pickingFolder.current) {
        controller.current?.abort();
        setBatch(undefined);
        setManagementFile(undefined);
      }
      setResults((prior) =>
        Object.fromEntries(
          Object.entries(prior).map(([key, value]) => [
            key,
            { ...value, readback: "recheck", management: false },
          ]),
        ),
      );
    }
    function visibility() {
      if (document.visibilityState === "hidden") interrupt();
    }
    const stop = installationRuntime.subscribe(() => {
      if (!installationRuntime.capture(owner)) interrupt();
    });
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("offline", interrupt);
    window.addEventListener("pagehide", interrupt);
    return () => {
      controller.current?.abort();
      stop();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("offline", interrupt);
      window.removeEventListener("pagehide", interrupt);
    };
  }, [owner]);

  const directory =
    !mobile &&
    typeof window !== "undefined" &&
    typeof (window as DirectoryPickerWindow).showDirectoryPicker === "function";

  async function run(work: (job: Job) => Promise<void>, initial = "保全状況を確認中です。") {
    if (!active || controller.current) return;
    const token = installationRuntime.capture(owner);
    if (!token) return;
    const operation = new AbortController();
    controller.current = operation;
    const unregister = installationRuntime.registerAbort(token, () => operation.abort());
    const job = homeVaultJob(owner, token, operation.signal, account);
    setBusy(true);
    setMessage(initial);
    try {
      await work(job);
      job.check();
    } catch {
      if (installationRuntime.isLocalCurrent(token))
        setMessage(
          operation.signal.aborted
            ? "中断しました。確認できた結果は履歴に残ります。不足分から再開できます。"
            : "処理を完了できませんでした。保存先または本人確認を確認し、再実行してください。",
        );
    } finally {
      unregister();
      controller.current = null;
      if (installationRuntime.isLocalCurrent(token)) setBusy(false);
    }
  }

  async function load(job: Job) {
    const fresh = await job.inventory();
    setRows(fresh);
    setHistory(readCustodyHistory(owner, "vault"));
    return fresh;
  }

  function publish(row: LocalCustodyRow, result: Result) {
    const key = rowKey(row);
    setResults((prior) => ({ ...prior, [key]: result }));
    if (
      result.readback === "match" ||
      result.readback === "mismatch" ||
      result.readback === "read_failed"
    )
      setHistory(
        rememberCustodyCheck(
          owner,
          "vault",
          key,
          result.readback,
          result.checkedAt ?? new Date().toISOString(),
        ),
      );
  }

  function unconfirmed(row: LocalCustodyRow, known: typeof history) {
    const key = rowKey(row);
    const prior = known.get(key);
    return results[key]?.readback !== "match" && prior?.outcome !== "match";
  }

  function folderBackup(onlyMissing: boolean) {
    void run(async (job) => {
      // The initial picker must be called within the button's user activation.
      let parent = folder.current;
      if (!parent) {
        pickingFolder.current = true;
        try {
          parent = await chooseExportDirectory();
        } finally {
          pickingFolder.current = false;
        }
      }
      job.check();
      folder.current = parent;
      setFolderSelected(true);
      const known = readCustodyHistory(owner, "vault");
      const targets = (await load(job)).filter(
        (row) =>
          row.exportSource &&
          (!onlyMissing ||
            unconfirmed(row, known) ||
            (account &&
              row.original &&
              results[rowKey(row)]?.readback === "recheck" &&
              written.current.get(rowKey(row))?.hasClosed(row.exportSource.exportName))),
      );
      let writer: Writer | undefined;
      const groups = new Map<Writer, LocalCustodyRow[]>();
      const checked: Record<string, LocalCustodyResult> = {};
      for (const [index, row] of targets.entries()) {
        job.check();
        const key = rowKey(row);
        const prior = written.current.get(key);
        const resume =
          onlyMissing &&
          prior?.hasClosed(row.exportSource!.exportName) &&
          !["mismatch", "read_failed"].includes(results[key]?.readback)
            ? prior
            : undefined;
        try {
          const output = resume ?? (writer ??= await createExportWriter(parent, job.check));
          const name = row.exportSource!.exportName;
          setMessage(`保存・照合中 ${index + 1} / ${targets.length} 件`);
          // If close completed before an interruption, retry with an independent read.
          const source = await job.sourceFile(row);
          if (!resume) {
            written.current.set(key, output);
            await output(name, source, job.check);
          }
          const file = await output.read(name, job.check);
          const state = await checkExternalBytes(
            file,
            row.size,
            row.exportSource!.digest.value,
            job.check,
          );
          const result: Result = {
            ...pendingResult,
            source: "verified",
            transfer: "written",
            readback: state,
            checkedAt: new Date().toISOString(),
            externalFilename: state === "match" ? file.name : null,
            location: output.directoryName,
          };
          publish(row, result);
          if (state === "match") {
            checked[row.id] = manifestResult(result);
            const group = groups.get(output) ?? [];
            group.push(row);
            groups.set(output, group);
          }
        } catch {
          job.check();
          publish(row, {
            ...pendingResult,
            transfer: written.current.get(key)?.hasClosed(row.exportSource!.exportName)
              ? "written"
              : "failed",
            readback: "read_failed",
          });
        }
      }

      // Also finish management files for earlier completed reads after an explicit stop.
      if (onlyMissing) {
        for (const row of rows ?? []) {
          if (!row.exportSource) continue;
          const key = rowKey(row);
          const result = results[key];
          const output = written.current.get(key);
          if (!output || result?.readback !== "match" || result.management || checked[row.id])
            continue;
          checked[row.id] = manifestResult(result);
          groups.set(output, [...(groups.get(output) ?? []), row]);
        }
      }
      let count = 0;
      if (groups.size === 1) setLocation(groups.keys().next().value!.directoryName);
      for (const [output, verified] of groups) {
        const originals = await job.currentL2(verified);
        for (let start = 0; start < originals.length; start += 100) {
          const slice = originals.slice(start, start + 100);
          const previous = [...manifests.current.values()].find(
            (manifest) =>
              manifest.location === output.directoryName &&
              manifest.files.length === slice.length &&
              manifest.files.every(
                ({ id, result }) =>
                  result.externalFilename === checked[id]?.externalFilename &&
                  slice.some((item) => item.id === id),
              ),
          );
          const manifest =
            previous ??
            makeLocalCustodyManifest(crypto.randomUUID(), output.directoryName, slice, checked);
          const [{ file }] = backupManifestFiles({ device: manifest });
          if (!output.hasClosed(file.name)) await output(file.name, file, job.check);
          const saved = await readLocalCustodyManifest(await output.read(file.name, job.check));
          verifyLocalCustodyManifest(saved, manifest);
          readbackMatchesLocalManifest(saved, slice, checked, output.directoryName);
          job.check();
          manifests.current.set(manifest.operationId, manifest);
          applyManagement(verified, new Set(slice.map((item) => item.id)));
          count += slice.length;
        }
      }
      setMessage(
        !targets.length && !groups.size
          ? "保存対象はありません。照合履歴がある原本は、保存先のファイルを選ぶと再照合できます。"
          : `${Object.keys(checked).length} 件の実ファイルが一致し、原本 ${count} 件分のL2確認用ファイルを読み戻しました。`,
      );
    });
  }

  function applyManagement(verified: LocalCustodyRow[], ids: ReadonlySet<string>) {
    setResults((prior) => {
      const next = { ...prior };
      for (const row of verified) {
        const key = rowKey(row);
        if (ids.has(row.id) && next[key]?.readback === "match")
          next[key] = { ...next[key], management: true };
      }
      return next;
    });
  }

  function prepareMobile(onlyMissing?: boolean) {
    void run(async (job) => {
      const targets = (await load(job)).filter((row) => row.exportSource);
      const known = readCustodyHistory(owner, "vault");
      const queue = new Set(
        onlyMissing === undefined
          ? mobileQueue
          : targets.filter((row) => !onlyMissing || unconfirmed(row, known)).map(rowKey),
      );
      setMobileQueue(new Set(queue));
      const remaining = targets.filter((row) => queue.has(rowKey(row)));
      const selected = nextMobileVaultBatch(remaining);
      const files: File[] = [];
      const ready: LocalCustodyRow[] = [];
      for (const row of selected) {
        try {
          files.push(await job.sourceFile(row));
          ready.push(row);
        } catch {
          job.check();
          queue.delete(rowKey(row));
          publish(row, { ...pendingResult, transfer: "failed", readback: "read_failed" });
        }
      }
      setMobileQueue(new Set(queue));
      const unsupported =
        remaining.length - remaining.filter((row) => row.size <= individualLimit).length;
      if (!files.length) {
        setMessage(
          unsupported
            ? `${unsupported} 件が端末書き出しの容量上限を超えています。フォルダー保存対応ブラウザーで保存してください。`
            : "この一括処理で準備する原本はありません。",
        );
        return;
      }
      const share = canShareFiles(files);
      const archive =
        files.length > 1 && !share ? await makeMobileVaultArchive(files, job.check) : undefined;
      job.check();
      setBatch({ files, rows: ready, archive });
      setMessage(`${stats(ready)} を準備しました。保存操作後、保存先からまとめて照合できます。`);
    }, "次の組の原本を準備しています。");
  }

  function handoff(share: boolean) {
    if (!active || !batch) return;
    const prepared = batch;
    void run(async (job) => {
      job.check();
      if (share) {
        if (!canShareFiles(prepared.files)) throw new Error("vault_share_unavailable");
        sharing.current = true;
        try {
          await navigator.share({ files: prepared.files });
        } finally {
          sharing.current = false;
        }
      } else {
        const file =
          prepared.archive ?? (prepared.files.length === 1 ? prepared.files[0] : undefined);
        if (!file) throw new Error("vault_batch_requires_archive");
        downloadFile(file);
      }
      const handedOff = !!installationRuntime.capture(owner);
      const completed = new Set(prepared.rows.map(rowKey));
      setMobileQueue((prior) => new Set([...prior].filter((key) => !completed.has(key))));
      const transfer = handedOff ? (share ? "shared" : "download_requested") : "unknown";
      setResults((prior) => ({
        ...prior,
        ...Object.fromEntries([...completed].map((key) => [key, { ...pendingResult, transfer }])),
      }));
      setBatch(undefined);
      setMessage(
        (handedOff
          ? share
            ? "端末にファイルを引き渡しました。"
            : "ダウンロードを要求しました。"
          : "端末への引渡し結果は未確認です。") +
          (prepared.archive ? "保存先でZIPを展開してください。" : "") +
          "保存先から原本を選んで照合してください。",
      );
    });
  }

  function verify(location: string, files: File[]) {
    void run(async (job) => {
      const fresh = (await load(job)).filter((row) => row.exportSource);
      const { originals, management } = separateCustodyFiles(files);
      if (management.length) {
        setResults((prior) =>
          Object.fromEntries(
            Object.entries(prior).map(([key, result]) => [
              key,
              result.location === location ? { ...result, management: false } : result,
            ]),
          ),
        );
      }
      const found = await discoverExternalFiles(
        fresh.map((row) => ({
          id: row.id,
          name: row.name,
          exportName: row.exportSource!.exportName,
          sha256: row.exportSource!.digest.value,
          size: row.size,
        })),
        originals,
        job.check,
        (done, total) => setMessage(`保存先のファイルを照合中 ${done} / ${total} 件`),
        undefined,
        undefined,
        true,
      );
      const verified: LocalCustodyRow[] = [];
      const current: Record<string, LocalCustodyResult> = {};
      for (const row of fresh) {
        const candidate = found.get(row.id);
        const prior = results[rowKey(row)];
        if (!candidate || candidate.state === "recheck") {
          if (prior?.location === location && prior.readback === "match") {
            current[row.id] = prior;
            verified.push(row);
          }
          continue;
        }
        try {
          if (candidate.state === "match") await job.sourceFile(row);
          const state = candidate.state === "ambiguous" ? "recheck" : candidate.state;
          const result: Result = {
            ...pendingResult,
            source: candidate.state === "ambiguous" ? "hold" : "verified",
            transfer: prior?.transfer ?? "pending",
            readback: state,
            checkedAt: new Date().toISOString(),
            externalFilename: candidate.state === "match" ? candidate.file.name : null,
            location,
            management:
              !management.length &&
              prior?.management &&
              prior.location === location &&
              candidate.state === "match" &&
              candidate.file.name === prior.externalFilename,
          };
          publish(row, result);
          if (state === "match") {
            current[row.id] = result;
            verified.push(row);
          }
        } catch {
          job.check();
          publish(row, { ...pendingResult, source: "hold", readback: "read_failed" });
        }
      }
      const verifiedKeys = new Set(verified.map(rowKey));
      setMobileQueue((prior) => new Set([...prior].filter((key) => !verifiedKeys.has(key))));
      const originalsForL2 = management.length ? await job.currentL2(verified) : [];
      const checked = new Map<string, string[]>();
      const duplicates = new Set<string>();
      let rejected = 0;
      for (const file of management) {
        try {
          const manifest = await readLocalCustodyManifest(file);
          if (checked.has(manifest.operationId) || duplicates.has(manifest.operationId)) {
            duplicates.add(manifest.operationId);
            checked.delete(manifest.operationId);
            throw new Error("vault_duplicate_manifest");
          }
          const expected = manifests.current.get(manifest.operationId);
          if (expected) verifyLocalCustodyManifest(manifest, expected);
          checked.set(
            manifest.operationId,
            readbackMatchesLocalManifest(manifest, originalsForL2, current, location),
          );
        } catch {
          job.check();
          rejected++;
        }
      }
      job.check();
      const confirmed = new Set([...checked.values()].flat());
      applyManagement(verified, confirmed);
      setMessage(
        `${verified.length} 件の実ファイルが一致し、原本 ${confirmed.size} 件分のL2確認用ファイルを確認しました。` +
          (rejected ? ` 確認できなかった確認用ファイルは ${rejected} 件です。` : ""),
      );
    });
  }

  function prepareManagement() {
    void run(async (job) => {
      const destination = location.trim();
      const matched = (rows ?? []).filter(
        (row) =>
          row.exportSource &&
          results[rowKey(row)]?.readback === "match" &&
          results[rowKey(row)].location === destination,
      );
      const originals = await job.currentL2(matched);
      const current = new Map<string, Result>(matched.map((row) => [row.id, results[rowKey(row)]]));
      const unchecked = originals.filter((original) => !current.get(original.id)?.management);
      const issued = new Set(
        [...manifests.current.values()]
          .filter((manifest) => manifest.location === destination)
          .flatMap((manifest) => manifest.files.map(({ id }) => id)),
      );
      const unissued = unchecked.filter((original) => !issued.has(original.id));
      const pending = (unissued.length ? unissued : unchecked).slice(0, 100);
      if (!pending.length) {
        setMessage(
          "新たに準備できる確認用ファイルはありません。保存済みの確認用ファイルは保存先から選んで照合できます。",
        );
        return;
      }
      const checked = Object.fromEntries(
        matched.map((row) => [row.id, manifestResult(results[rowKey(row)])]),
      );
      const manifest = makeLocalCustodyManifest(crypto.randomUUID(), destination, pending, checked);
      const [{ file }] = backupManifestFiles({ device: manifest });
      setManagementFile({ file, manifest });
      setMessage("確認用ファイルを準備しました。原本と同じ非公開の場所に保存してください。");
    });
  }

  const available = rows?.filter((row) => row.exportSource) ?? [];
  const saved = available.filter((row) => results[rowKey(row)]?.transfer === "written");
  const handed = available.filter((row) =>
    ["download_requested", "shared"].includes(results[rowKey(row)]?.transfer),
  );
  const matched = available.filter((row) => results[rowKey(row)]?.readback === "match");
  const managementChecked = matched.filter((row) => results[rowKey(row)].management);
  const historic = available.filter(
    (row) => results[rowKey(row)]?.readback !== "match" && !!history.get(rowKey(row))?.matchedAt,
  );
  const mismatch = available.filter(
    (row) =>
      results[rowKey(row)]?.readback === "mismatch" ||
      (!results[rowKey(row)]?.readback && history.get(rowKey(row))?.outcome === "mismatch"),
  );
  const held =
    rows?.filter(
      (row) =>
        !row.exportSource ||
        results[rowKey(row)]?.source === "hold" ||
        results[rowKey(row)]?.readback === "read_failed" ||
        (!directory && row.size > individualLimit),
    ) ?? [];
  const disabled = !active || busy;
  const pendingCount = available.filter(
    (row) => mobileQueue.has(rowKey(row)) && row.size <= individualLimit,
  ).length;

  return (
    <section className="space-y-3 rounded border p-3" aria-label="Vault原本の外部保全">
      <h2 className="font-semibold">Vault原本を端末のファイルにまとめて保存</h2>
      <button
        type="button"
        className={secondaryButtonClass}
        disabled={disabled}
        onClick={() =>
          void run(async (job) => {
            await load(job);
            setMessage("");
          })
        }
      >
        {rows ? "Vault原本一覧を読み直す" : "Vault原本の一括保存・照合を開く"}
      </button>
      {!active && retry && (
        <button type="button" className={secondaryButtonClass} onClick={retry}>
          本人確認をやり直す
        </button>
      )}
      {rows && (
        <>
          <dl className="grid grid-cols-2 gap-1 text-sm">
            <dt>Vault原本</dt>
            <dd>{stats(rows)}</dd>
            <dt>保存済み（書込終了）</dt>
            <dd>{stats(saved)}</dd>
            <dt>端末への引渡し</dt>
            <dd>{stats(handed)}</dd>
            <dt>実ファイル照合済み</dt>
            <dd>{stats(matched)}</dd>
            <dt>L2確認用ファイル照合済み</dt>
            <dd>{stats(managementChecked)}</dd>
            <dt>未確認</dt>
            <dd>{stats(available.filter((row) => !matched.includes(row)))}</dd>
            <dt>過去の照合履歴</dt>
            <dd>{stats(historic)}</dd>
            <dt>不一致</dt>
            <dd>{stats(mismatch)}</dd>
            <dt>保留</dt>
            <dd>{stats(held)}</dd>
          </dl>
          <p className="text-sm">
            未同期の原本も保存・照合できます。L2確認用ファイルには正規の関連付けを確認できた原本が入ります。原本と確認用ファイルは本人だけが管理する場所に保存してください。
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={buttonClass}
              disabled={disabled || !!batch || !available.length}
              onClick={() => (directory ? folderBackup(false) : prepareMobile(false))}
            >
              Vault原本をすべて一括保存
            </button>
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={disabled || !!batch || !available.length}
              onClick={() => (directory ? folderBackup(true) : prepareMobile(true))}
            >
              外部保全の未確認・不足分だけ一括保存
            </button>
            {directory && (
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={disabled}
                onClick={() => {
                  folder.current = null;
                  setMobile(true);
                }}
              >
                ファイル共有・ダウンロードで保存
              </button>
            )}
            {directory && folderSelected && (
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={disabled}
                onClick={() => {
                  folder.current = null;
                  written.current.clear();
                  setFolderSelected(false);
                  setMessage("次の一括保存で保存先フォルダーを選べます。");
                }}
              >
                保存先フォルダーを選び直す
              </button>
            )}
            {mobile &&
              typeof (window as DirectoryPickerWindow).showDirectoryPicker === "function" && (
                <button
                  type="button"
                  className={secondaryButtonClass}
                  disabled={disabled || !!batch}
                  onClick={() => setMobile(false)}
                >
                  フォルダーで保存
                </button>
              )}
          </div>
          {!directory && (
            <p className="text-sm">
              分割して準備し、組ごとに共有またはダウンロードします。ZIPは保存先で展開し、原本を選んで照合してください。
            </p>
          )}
          {batch && (
            <div className="flex flex-wrap gap-2">
              {canShareFiles(batch.files) && (
                <button
                  type="button"
                  className={buttonClass}
                  disabled={disabled}
                  onClick={() => handoff(true)}
                >
                  この組を共有して保存
                </button>
              )}
              {(batch.archive || batch.files.length === 1) && (
                <button
                  type="button"
                  className={buttonClass}
                  disabled={disabled}
                  onClick={() => handoff(false)}
                >
                  {batch.archive ? "この組のZIPを保存" : "この原本をファイルに保存"}
                </button>
              )}
              {!batch.archive && batch.files.length > 1 && (
                <button
                  type="button"
                  className={secondaryButtonClass}
                  disabled={disabled}
                  onClick={() =>
                    void run(async (job) => {
                      setBatch({
                        ...batch,
                        archive: await makeMobileVaultArchive(batch.files, job.check),
                      });
                      setMessage("ZIPを準備しました。保存後に展開してください。");
                    })
                  }
                >
                  この組のZIPを準備
                </button>
              )}
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={disabled}
                onClick={() => setBatch(undefined)}
              >
                準備した組を取り消す
              </button>
            </div>
          )}
          {!directory && !batch && pendingCount > 0 && (
            <button
              type="button"
              className={secondaryButtonClass}
              disabled={disabled}
              onClick={() => prepareMobile()}
            >
              次の組を準備（残り {pendingCount} 件）
            </button>
          )}
          {!directory && (
            <p className="text-sm">
              各組は最大 {formatCustodySize(mobileVaultBatchBytes)} です。大きい原本は1件ずつ扱い、
              {formatCustodySize(individualLimit)}{" "}
              を超える場合はフォルダー保存対応ブラウザーを使ってください。
            </p>
          )}
          <ExternalReadback
            disabled={disabled}
            includeManifest
            location={location}
            onLocation={setLocation}
            onCancel={() => setMessage("ファイル選択を取り消しました。")}
            onFiles={(files) => verify(location.trim(), files)}
          />
          <button
            type="button"
            className={secondaryButtonClass}
            disabled={
              disabled ||
              !!managementFile ||
              !location.trim() ||
              !matched.some(
                (row) => row.original && results[rowKey(row)].location === location.trim(),
              )
            }
            onClick={prepareManagement}
          >
            L2確認用ファイルを準備
          </button>
          {managementFile && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={buttonClass}
                disabled={disabled}
                onClick={() =>
                  void run(async (job) => {
                    job.check();
                    downloadFile(managementFile.file);
                    manifests.current.set(
                      managementFile.manifest.operationId,
                      managementFile.manifest,
                    );
                    setManagementFile(undefined);
                    setMessage(
                      "確認用ファイルのダウンロードを要求しました。保存先から選んで照合してください。",
                    );
                  })
                }
              >
                L2確認用ファイルを保存
              </button>
              <button
                type="button"
                className={secondaryButtonClass}
                disabled={disabled}
                onClick={() => setManagementFile(undefined)}
              >
                確認用ファイルを取り消す
              </button>
            </div>
          )}
        </>
      )}
      <CustodyProgress message={message} busy={busy} onCancel={() => controller.current?.abort()} />
    </section>
  );
}
