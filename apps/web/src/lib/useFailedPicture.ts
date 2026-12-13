import { useLayoutEffect, useState } from "react";
import { useProjectStore } from "../stores/project";

/** Retry a failed picture once when its host reconnects or releases the memory hold. Keep loaded pictures mounted. */
export function useFailedPicture() {
  const [failed, setFailed] = useState<string>();
  useLayoutEffect(() => {
    if (!failed) return;
    const retry = () => setFailed(undefined);
    const unsubscribe = useProjectStore.subscribe(({ current }, before) => {
      if (before.current?.resources?.memory && current?.id === before.current.id && !current.resources?.memory) retry();
    });
    window.addEventListener("scarlet:reconnected", retry);
    return () => {
      unsubscribe();
      window.removeEventListener("scarlet:reconnected", retry);
    };
  }, [failed]);
  return [failed, setFailed] as const;
}
