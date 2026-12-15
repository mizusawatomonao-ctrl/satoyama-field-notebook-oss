import { EmptyState, Page, PageHeader } from "@/components/ui";

export default function ManagementSessionNotFound() {
  return (
    <Page>
      <PageHeader
        title="管理情報を利用できません"
        back={{ href: "/management/sessions", label: "公式セッション管理" }}
      />
      <EmptyState>この管理情報を表示できません。</EmptyState>
    </Page>
  );
}
