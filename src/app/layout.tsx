import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";
import "./globals.css";
import { SyncBadge } from "@/components/queue/sync-badge";
import { ActiveNamespaceProvider } from "@/components/installation/active-namespace-provider";
import { BodySyncRunner } from "@/components/field/body-sync-runner";

export const metadata: Metadata = {
  title: "Satoyama Field Notebook",
  description: "里山の生物多様性フィールドノート（v0.1.1）",
  applicationName: "Satoyama Field Notebook",
  manifest: "/manifest.webmanifest",
  appleWebApp: { capable: true, statusBarStyle: "default", title: "Satoyama" },
  icons: { icon: "/icons/icon-192.png", apple: "/icons/icon-192.png" },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#2f6b3a",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html
      lang="ja"
      className="h-full antialiased"
      data-owner-preview={process.env.V2_PREVIEW_ONLY_ENABLED === "true"}
    >
      <body className="flex min-h-full flex-col">
        <ActiveNamespaceProvider>
          {children}
          <SyncBadge />
          <BodySyncRunner />
        </ActiveNamespaceProvider>
      </body>
    </html>
  );
}
