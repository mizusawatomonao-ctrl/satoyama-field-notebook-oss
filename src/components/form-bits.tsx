"use client";

import { useEffect, useRef } from "react";
import { useFormStatus } from "react-dom";
import { buttonClass } from "./ui";
import { instantToWallTime } from "@/lib/time/zoned";

export function SubmitButton({
  children,
  pendingLabel = "保存中…",
  className = buttonClass,
  disabled = false,
}: {
  children: React.ReactNode;
  pendingLabel?: string;
  className?: string;
  disabled?: boolean;
}) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending || disabled} className={className}>
      {pending ? pendingLabel : children}
    </button>
  );
}

const FALLBACK_ZONE = "Asia/Tokyo";

/**
 * datetime-local input plus (when no zone is given) a hidden time_zone field.
 * The default value ("now") and the device zone are only known in the browser,
 * so they are written into the uncontrolled inputs after hydration; the server
 * never guesses a zone.
 */
export function WallTimeInput({
  name,
  timeZone,
  defaultInstant,
  required = true,
  withSeconds = false,
}: {
  name: string;
  timeZone?: string;
  defaultInstant?: string;
  required?: boolean;
  withSeconds?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const zoneRef = useRef<HTMLInputElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const initialZone = timeZone ?? FALLBACK_ZONE;

  useEffect(() => {
    const deviceZone = Intl.DateTimeFormat().resolvedOptions().timeZone || FALLBACK_ZONE;
    const effective = timeZone ?? deviceZone;
    if (zoneRef.current) zoneRef.current.value = effective;
    if (labelRef.current) labelRef.current.textContent = effective;
    if (inputRef.current && !defaultInstant && inputRef.current.value === "") {
      inputRef.current.value = instantToWallTime(new Date(), effective, withSeconds);
    }
  }, [timeZone, defaultInstant, withSeconds]);

  return (
    <>
      <input
        ref={inputRef}
        type="datetime-local"
        name={name}
        required={required}
        step={withSeconds ? 1 : undefined}
        defaultValue={
          defaultInstant ? instantToWallTime(defaultInstant, initialZone, withSeconds) : ""
        }
        className="w-full rounded-md border border-current/30 bg-transparent px-3 py-3 text-base"
      />
      {timeZone ? null : (
        <input ref={zoneRef} type="hidden" name="time_zone" defaultValue={initialZone} />
      )}
      <span className="text-xs opacity-60">
        タイムゾーン: <span ref={labelRef}>{initialZone}</span>
      </span>
    </>
  );
}
