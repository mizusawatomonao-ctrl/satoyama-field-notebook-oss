/** Loopback fixture only: never calls real Auth, RPC, Storage or Hosted. */
import { getQueueDb } from "../../src/lib/queue/db";
import { namespace } from "./lf-e0-namespace";

export async function completeGuardedSignOut() {
  const seals = await getQueueDb(namespace).custody_switch_seals.toArray();
  const proof = document.getElementById("signout-proof")!;
  proof.textContent = JSON.stringify(seals.map((seal) => seal.state));
  const response = await fetch("/synthetic-signout", { method: "POST" });
  return { ok: response.ok };
}

const unavailable = async (): Promise<never> => {
  throw new Error("fixture_delivery_not_available");
};
export const syncObservation = unavailable;
export const prepareMediaUpload = unavailable;
export const confirmMediaUpload = unavailable;
export const prepareImageDerivativeUpload = unavailable;
export const confirmImageDerivativeUpload = unavailable;
export const queueSurveyVersion = unavailable;
