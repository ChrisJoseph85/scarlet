import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useOutletContext } from "react-router-dom";

/** A gallery keeps its own actions and busy state, but shares the heading with the window controls. */
export function SettingsSectionActions({ children }: { children: ReactNode }) {
  const heading = useOutletContext<HTMLDivElement | null>();
  return heading ? createPortal(children, heading) : children;
}
