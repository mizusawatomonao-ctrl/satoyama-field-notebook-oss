import type { ActiveNamespace } from "../../src/lib/queue/db";
import { withNativeMediaContext as withSyntheticNativeMediaContext } from "./v2-observation-media-boundaries";
/** Browser test boundaries only. Uses real Vault, sidecar, operation and UI. */
import { namespace } from "./v2-observation-namespace";
import { installationRuntime, type ContextToken } from "../../src/lib/installation/runtime";
import { uploadResultSchema } from "../../src/lib/media/native-v2/contract";
export {
  enqueueObservation,
  runSync,
  updateObservation,
  getObservationMediaCreatorSafe,
} from "./v2-observation-media-boundaries";
export async function resolveActiveNamespace() {
  return namespace;
}
export async function syncVlfObservation(input: unknown) {
  const response = await fetch("/synthetic-vlf-body", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error("unknown");
  return response.json();
}
export class NativeMediaContext {
  constructor(
    readonly token: ContextToken,
    readonly signal: AbortSignal,
  ) {}
  assertCurrent() {
    if (this.signal.aborted || !installationRuntime.isCurrent(this.token)) throw new Error("stale");
  }
  async headers() {
    this.assertCurrent();
    return {};
  }
  async call(input: unknown) {
    this.assertCurrent();
    const response = await fetch("/synthetic-media", {
      method: "POST",
      body: JSON.stringify(input),
      signal: this.signal,
    });
    this.assertCurrent();
    return uploadResultSchema.parse(await response.json());
  }
  storage = {
    from: () => ({
      upload: async (path: string, file: Blob) => {
        this.assertCurrent();
        const response = await fetch(`/synthetic-upload?path=${encodeURIComponent(path)}`, {
          method: "POST",
          body: file,
          signal: this.signal,
        });
        return { error: response.ok ? null : new Error("unknown") };
      },
    }),
  };
}
export async function vlfSyncAvailable() {
  return (await fetch("/synthetic-vlf-enabled")).json();
}

export async function withNativeMediaContext<T>(
  owner: ActiveNamespace,
  signal: AbortSignal,
  work: Parameters<typeof withSyntheticNativeMediaContext<T>>[2],
) {
  return withSyntheticNativeMediaContext(owner, signal, async (context) => {
    Object.assign(context.client, {
      from: (table: string) => {
        if (table !== "observations") throw new Error("unexpected_table");
        const params = new URLSearchParams();
        async function read() {
          const response = await fetch("/synthetic-custody-observation?" + params, { signal });
          return response.ok
            ? { data: await response.json(), error: null }
            : { data: null, error: true };
        }
        const query = {
          select: () => query,
          in: (key: string, ids: string[]) => {
            params.set(key, ids.join(","));
            params.set("list", "1");
            return query;
          },
          eq: (key: string, value: string) => {
            params.set(key, value);
            return query;
          },
          is: () => query,
          abortSignal: () => (params.has("list") ? read() : query),
          maybeSingle: read,
        };
        return query;
      },
    });
    return work(context);
  });
}
