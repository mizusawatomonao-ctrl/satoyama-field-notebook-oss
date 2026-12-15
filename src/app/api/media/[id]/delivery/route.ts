import { createDeliveryDb, deliveryDbConfig } from "@/lib/media/delivery/db";
import { createIdentityVerifier } from "@/lib/media/delivery/identity";
import { createStoragePreparer } from "@/lib/media/delivery/storage";
import { registerDelivery } from "@/lib/media/delivery/control";
import { deliver, refusal } from "@/lib/media/delivery/protocol";
import { configuredDerivativeValidator } from "@/lib/media/delivery/derivative-validator";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  if (process.env.MEDIA_DELIVERY_ENABLED !== "true") return refusal();
  try {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
    const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!;
    const verify = createIdentityVerifier(url, key);
    return await deliver(request, (await context.params).id, {
      verify,
      accountActive: verify.accountActive,
      db: createDeliveryDb(deliveryDbConfig()),
      prepare: createStoragePreparer(url, process.env.MEDIA_DELIVERY_STORAGE_KEY!, fetch, true),
      register: registerDelivery,
      validator: configuredDerivativeValidator(),
    });
  } catch {
    return refusal(503);
  }
}
// Next's automatic HEAD would otherwise execute GET and consume/audit a preparation.
export function HEAD() {
  return refusal(405);
}
