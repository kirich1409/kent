import { useCallback, useRef, type ReactNode } from "react";

import { useAppServices } from "@/app-facade";
import { useWindowFileDrops } from "./fileDrops";
import { SidebarHost } from "./sidebar";
import { sidebarDestinationPolicy } from "./sidebarDestinationPolicy";
import { SidebarProvider } from "./sidebarProvider";

export function MeasuredScreenshotSidebar({ children }: Readonly<{ children: ReactNode }>) {
  useWindowFileDrops(useAppServices());
  const main = useRef<HTMLDivElement | null>(null);
  const measure = useCallback((element: HTMLDivElement | null) => {
    main.current = element;
    if (element !== null) element.getBoundingClientRect = () => new DOMRect(0, 130, window.innerWidth, 600);
  }, []);
  return (
    <SidebarProvider policy={sidebarDestinationPolicy} mainPaneRef={main}>
      <div ref={measure}>{children}</div>
      <SidebarHost />
    </SidebarProvider>
  );
}
