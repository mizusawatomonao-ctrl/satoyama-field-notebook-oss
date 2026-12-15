# RLS tests

Two-user Row Level Security tests (Vitest + `pg`). Each test impersonates a
signed-in user the same way PostgREST does: `set local role authenticated`
plus `request.jwt.claims`, inside one transaction.

| Env | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | `postgresql://postgres:postgres@127.0.0.1:54322/postgres` | superuser connection to the DB under test |
| `RLS_TEST_MODE` | `supabase` | `supabase`: migrations already applied by the Supabase CLI. `shim`: plain PostgreSQL; the global setup wipes `public/auth/storage/extensions`, loads `supabase-shim.sql` and applies `supabase/migrations/*.sql` (database name must end with `_test`). |

```bash
# against local Supabase (Docker)
pnpm db:start            # applies migrations
RLS_M4_DATABASE_URL=postgresql://supabase_admin:postgres@127.0.0.1:54322/postgres pnpm test:rls

# against any PostgreSQL 16+ without Docker
createdb satoyama_rls_test
DATABASE_URL=postgresql://postgres@127.0.0.1:5432/satoyama_rls_test RLS_TEST_MODE=shim pnpm test:rls
```

The M4 fixture pool requires the disposable local Supabase stack's existing
`supabase_admin` superuser. Set `RLS_M4_DATABASE_URL` only for that pool, pointing
to the same loopback host, port and database as `DATABASE_URL`. Existing fixtures
and shared cleanup keep `postgres`: Location guards deliberately distinguish the
RPC owner from other roles, even superusers. The plain PostgreSQL shim's existing
superuser pool needs no override.
Supabase's `postgres` is not a superuser: creating a role gives its creator ADMIN
but not SET membership, so it cannot impersonate `media_delivery_server` merely
because it applied migration 0039. Do not fix this by granting the server role
to `postgres` or any client/API role. Only M4's test connection changes; migrations
and role grants remain untouched. Authorization assertions still run under
explicit `SET LOCAL ROLE`, and M4's separate real-login test verifies ordinary
and dedicated delivery logins without superuser impersonation. Use this
administrative connection only for isolated local fixtures, never Hosted.

Test users are inserted directly into `auth.users` (which fires the profile
trigger) and deleted, together with everything they created, in `afterAll`.

`program-session-authz.test.ts` is the PR3 hostile suite. It covers Program
authority separation, leader eligibility, official v2 Session creation,
server-time membership validity, version-exclusive parent/descendant RLS,
one-way cutover and its lock race, immutable creator/parent edges, and the
temporary v2 media deny boundary.
