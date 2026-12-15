"use client";

import { useActionState } from "react";
import { signInWithPassword, type SignInState } from "./actions";

const initialState: SignInState = {};

export function LoginForm() {
  const [state, formAction, pending] = useActionState(signInWithPassword, initialState);

  return (
    <form action={formAction} className="flex flex-col gap-4">
      <label className="flex flex-col gap-1 text-sm">
        メールアドレス
        <input
          name="email"
          type="email"
          autoComplete="email"
          inputMode="email"
          required
          className="rounded-md border border-current/30 bg-transparent px-3 py-3 text-base"
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        パスワード
        <input
          name="password"
          type="password"
          autoComplete="current-password"
          required
          className="rounded-md border border-current/30 bg-transparent px-3 py-3 text-base"
        />
      </label>
      {state.error ? (
        <p role="alert" className="text-sm text-red-700">
          {state.error}
        </p>
      ) : null}
      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-accent px-4 py-3 text-base font-medium text-white disabled:opacity-60"
      >
        {pending ? "ログイン中…" : "ログイン"}
      </button>
    </form>
  );
}
