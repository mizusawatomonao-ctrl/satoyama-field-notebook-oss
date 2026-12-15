"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { useActiveNamespace } from "@/components/installation/active-namespace-provider";
import {
  officialCreateStorageKey,
  readSavedCreateOperation,
} from "@/lib/field/official-session-create-contract";
import { secondaryButtonClass } from "@/components/ui";

const subscribe = () => () => {};
export function OfficialSessionCreated({ surveyId }: { surveyId: string }) {
  const mounted = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  const { namespace, loading } = useActiveNamespace();
  const storageKey = namespace ? `${officialCreateStorageKey}:${namespace.auth_context_id}` : null;
  return mounted && !loading && storageKey ? (
    <MountedSessionCreated
      key={`${storageKey}:${surveyId}`}
      surveyId={surveyId}
      storageKey={storageKey}
    />
  ) : null;
}

function MountedSessionCreated({ surveyId, storageKey }: { surveyId: string; storageKey: string }) {
  // The URL only selects this flow. Confirm the current Account's saved result
  // before rendering any success text, including the first client render.
  const [saved] = useState(() => {
    try {
      const operation = readSavedCreateOperation(sessionStorage.getItem(storageKey));
      return operation?.surveyId === surveyId ? operation : null;
    } catch {
      return null;
    }
  });
  const [message, setMessage] = useState("");
  useEffect(() => {
    if (!saved) return;
    try {
      const current = readSavedCreateOperation(sessionStorage.getItem(storageKey));
      if (current?.id === saved.id && current.surveyId === surveyId)
        sessionStorage.removeItem(storageKey);
    } catch {
      /* optional persistence */
    }
  }, [saved, surveyId, storageKey]);
  async function copy(link: boolean) {
    const value = link
      ? new URL(`/management/sessions/${surveyId}`, window.location.origin).href
      : surveyId;
    try {
      await navigator.clipboard.writeText(value);
      setMessage("コピーしました。");
    } catch {
      setMessage("下のコードまたはリンクを選択してコピーしてください。");
    }
  }
  if (!saved) return null;
  return (
    <div className="space-y-3">
      <p role="status">公式セッションを作成し、開始しました。</p>
      <button className={secondaryButtonClass} onClick={() => copy(false)}>
        セッションコードをコピー
      </button>
      <button className={secondaryButtonClass} onClick={() => copy(true)}>
        管理リンクをコピー
      </button>
      <a
        className="block break-all text-accent"
        href={`/management/sessions/${surveyId}`}
      >{`/management/sessions/${surveyId}`}</a>
      <p role="status">{message}</p>
    </div>
  );
}
