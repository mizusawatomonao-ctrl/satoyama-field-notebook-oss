import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { HOME_PATH, LOGIN_PATH, isPublicPath } from "@/lib/auth/routes";
import { isTransientAuthError } from "@/lib/auth/availability";
import { photoCustodyTrialEnabled } from "@/lib/photo-custody/trial";

export function applyProtectedCacheHeaders(response: NextResponse, pathname: string): NextResponse {
  if (!isPublicPath(pathname)) {
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("Pragma", "no-cache");
  }
  return response;
}

/**
 * Redirect-only proxy (Next.js 16 `proxy.ts`).
 *  1. Refreshes the Supabase session cookie so Server Components see a valid token.
 *  2. Sends signed-out visitors of protected pages to /login and signed-in
 *     visitors of /login to the home page.
 * Authorization decisions are made in the DAL (src/lib/auth/dal.ts), not here.
 */
export async function proxy(request: NextRequest) {
  // Deny HTTP and RSC before streaming/auth, including descendants when OFF.
  if (
    !photoCustodyTrialEnabled() &&
    (request.nextUrl.pathname === "/my/photos" ||
      request.nextUrl.pathname.startsWith("/my/photos/"))
  ) {
    return new NextResponse(null, {
      status: 404,
      headers: { "Cache-Control": "private, no-store" },
    });
  }
  // LF-E0 remains unreachable in every production build, before Auth/network work.
  if (
    request.nextUrl.pathname === "/dev/local-photos" ||
    request.nextUrl.pathname.startsWith("/dev/local-photos/")
  ) {
    if (process.env.NODE_ENV !== "development")
      return new NextResponse(null, {
        status: 404,
        headers: { "Cache-Control": "private, no-store" },
      });
  }
  let response = NextResponse.next({ request });

  // Bearer-only Media routes verify the original credential without cookie substitution.
  if (
    request.nextUrl.pathname === "/api/media/native-v2" ||
    request.nextUrl.pathname === "/api/media/owner-preview" ||
    request.nextUrl.pathname === "/api/media/observation-list" ||
    request.nextUrl.pathname === "/api/media/original-custody" ||
    /^\/api\/media\/[^/]+\/(delivery|thumbnail)$/.test(request.nextUrl.pathname)
  ) {
    return applyProtectedCacheHeaders(response, request.nextUrl.pathname);
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!supabaseUrl || !supabaseKey) {
    // Misconfigured deployment: fail closed for protected pages.
    return isPublicPath(request.nextUrl.pathname)
      ? response
      : applyProtectedCacheHeaders(
          NextResponse.redirect(new URL(LOGIN_PATH, request.url)),
          request.nextUrl.pathname,
        );
  }

  const supabase = createServerClient(supabaseUrl, supabaseKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) =>
          response.cookies.set(name, value, options),
        );
      },
    },
  });

  // Do not run code between createServerClient and getClaims(): the call
  // refreshes the session and writes cookies through setAll above.
  const { data, error } = await supabase.auth.getClaims();
  const signedIn = Boolean(data?.claims);
  const { pathname } = request.nextUrl;
  if (pathname === "/my/original-custody" && isTransientAuthError(error))
    return applyProtectedCacheHeaders(response, pathname);

  if (!signedIn && !isPublicPath(pathname)) {
    const url = request.nextUrl.clone();
    url.pathname = LOGIN_PATH;
    url.search = "";
    return applyProtectedCacheHeaders(NextResponse.redirect(url), pathname);
  }

  if (signedIn && pathname === LOGIN_PATH) {
    const url = request.nextUrl.clone();
    url.pathname = HOME_PATH;
    url.search = "";
    return NextResponse.redirect(url);
  }

  return applyProtectedCacheHeaders(response, pathname);
}

export const config = {
  matcher: [
    // Skip Next.js internals, static assets and PWA files.
    "/((?!_next/static|_next/image|favicon\\.ico|manifest\\.webmanifest|sw\\.js|swe-worker-|icons/|~offline|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|xml)$).*)",
  ],
};
