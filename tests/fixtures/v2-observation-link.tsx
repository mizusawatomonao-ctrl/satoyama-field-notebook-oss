import type { ComponentProps } from "react";
/** Framework navigation boundary for the standalone component harness. */
export default function FixtureLink(props: ComponentProps<"a">) {
  return <a {...props} />;
}
export function useRouter() {
  return {
    refresh() {
      /* Navigation boundary only. */
    },
  };
}
