"use client";

import { useEffect, useId, useRef, useState } from "react";
import { copyOriginalForPage, ORIGINAL_READ_MESSAGE } from "@/lib/media/native-v2/original-file";

export interface OriginalSelection {
  id: string;
  /** Clears only this selection, never a newer File owned by the same input. */
  clear(): void;
}

/** Read while the input still owns its selection, then retain exact bytes in page memory. */
export function OriginalFilePicker({
  label,
  accept,
  capture,
  multiple,
  disabled,
  onFiles,
  onError,
  onActivity,
  vaultFirst = false,
}: {
  label: string;
  accept: string;
  capture?: "environment";
  multiple?: boolean;
  disabled?: boolean;
  onFiles(files: File[], selection: OriginalSelection): void | boolean | Promise<void | boolean>;
  onError(message: string): void;
  onActivity?(active: boolean): void;
  /** Deliver the File while input owns it, before memory copy/metadata work. */
  vaultFirst?: boolean;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const running = useRef(false);
  const selectionId = useRef<string | null>(null);
  const live = useRef(false);
  const [reading, setReading] = useState(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  return (
    <div>
      <button
        type="button"
        disabled={disabled || reading}
        aria-controls={id}
        className="min-h-11 w-full rounded-md border border-current/40 px-4 py-3 text-base font-semibold disabled:opacity-50"
        onClick={() => input.current?.click()}
      >
        {reading ? "原本を読み取り中…" : label}
      </button>
      <input
        id={id}
        ref={input}
        className="hidden"
        type="file"
        aria-label={label}
        accept={accept}
        capture={capture}
        multiple={multiple}
        disabled={disabled || reading}
        onChange={async (event) => {
          if (running.current || disabled) return;
          const element = event.currentTarget;
          const selected = Array.from(element.files ?? []);
          if (!selected.length) return;
          running.current = true;
          const id = crypto.randomUUID();
          selectionId.current = id;
          let explicitlyCleared = false;
          const selection: OriginalSelection = {
            id,
            clear: () => {
              if (!live.current || selectionId.current !== id) return;
              explicitlyCleared = true;
              if (!running.current) element.value = "";
            },
          };
          setReading(true);
          onActivity?.(true);
          // Keep the callback from this selection's binding/generation across awaits.
          const deliver = onFiles;
          let clear = !vaultFirst;
          try {
            const files: File[] = [];
            for (const file of selected)
              files.push(vaultFirst ? file : await copyOriginalForPage(file));
            if (live.current) clear = (await deliver(files, selection)) !== false;
          } catch (error) {
            if (live.current)
              onError(error instanceof Error ? error.message : ORIGINAL_READ_MESSAGE);
          } finally {
            // Never clear the content-URI-backed selection before reads settle.
            if ((clear || explicitlyCleared) && selectionId.current === id) element.value = "";
            running.current = false;
            if (live.current) {
              setReading(false);
            }
            onActivity?.(false);
          }
        }}
      />
    </div>
  );
}
