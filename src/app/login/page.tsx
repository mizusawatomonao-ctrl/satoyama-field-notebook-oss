import type { Metadata } from "next";
import { LoginForm } from "./login-form";

export const metadata: Metadata = {
  title: "ログイン | Satoyama Field Notebook",
};

export default function LoginPage() {
  return (
    <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-6 p-4">
      <div>
        <h1 className="text-xl font-semibold">Satoyama Field Notebook</h1>
        <p className="mt-1 text-sm opacity-70">
          登録済みのアカウントでログインしてください。アカウントは管理者が作成します。
        </p>
      </div>
      <LoginForm />
    </main>
  );
}
