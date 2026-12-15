import { z } from "zod";

/**
 * Public (browser-safe) configuration. Only NEXT_PUBLIC_ values that are
 * safe to ship to the client belong here. The Supabase publishable/anon key
 * is designed to be public; every table is protected by RLS.
 *
 * Secrets (AI provider keys, the Supabase secret key) are NEVER read here and
 * never use the NEXT_PUBLIC_ prefix.
 */
const publicEnvSchema = z.object({
  NEXT_PUBLIC_SUPABASE_URL: z.url({ message: "NEXT_PUBLIC_SUPABASE_URL must be a URL" }),
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z
    .string()
    .min(1, "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY is required"),
});

export type PublicEnv = z.infer<typeof publicEnvSchema>;

export function getPublicEnv(): PublicEnv {
  // Referenced literally so Next.js can inline them for the browser bundle.
  return publicEnvSchema.parse({
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  });
}
