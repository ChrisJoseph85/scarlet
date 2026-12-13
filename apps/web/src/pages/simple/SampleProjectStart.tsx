import { useState } from "react";
import { Icon, InlineError, Spinner } from "../../components/ui/primitives";
import { activeDevice, errorMessage } from "../../lib/client";
import { desktop } from "../../lib/desktop";
import { useDeviceList } from "../../lib/linkedDevices";
import { player } from "../../lib/player";
import { recordCheckpoint } from "../../lib/usageCheckpoints";
import { projectComputers } from "../projects/deviceProjects";
import { NewProjectModal } from "../projects/NewProjectModal";

/** Pick first so cancelling never creates a project or adds files to the sample. */
export function SampleProjectStart({ notice, local, firstProject }: { notice: string; local?: boolean; firstProject: boolean }) {
  const [picking, setPicking] = useState(false);
  const [files, setFiles] = useState<string[]>();
  const [error, setError] = useState("");
  const { view } = useDeviceList();
  const pick = async () => {
    if (picking || files) return;
    setPicking(true);
    setError("");
    player.pause();
    recordCheckpoint({ event: "onboarding.progress", step: "sample_import_clicked" });
    try {
      const chosen = await desktop.pickFiles();
      if (chosen.length) setFiles(chosen);
      else recordCheckpoint({ event: "onboarding.progress", step: "sample_import_cancelled" });
    } catch (e) {
      recordCheckpoint({ event: "onboarding.progress", step: "sample_import_failed" });
      setError(errorMessage(e));
    } finally {
      setPicking(false);
    }
  };
  // A linked sample already targets its own computer. A local sample offers the usual choice of project home.
  const { homes, here, connecting } = projectComputers(activeDevice ? null : view);

  return <>
    <div className="sample-project-start shrink-0 border-b border-[var(--color-seam)] px-4 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-description text-muted">Sample project</span>
        <button type="button" className="btn-ghost bg-raised border-transparent hover:bg-line" disabled={picking} onClick={() => void pick()}
          title="Choose files for a new project. This sample stays in your library.">
          {picking ? <Spinner className="size-3" /> : <Icon name="plus" size={14} />}
          Edit my own footage
        </button>
      </div>
      <InlineError>{error}</InlineError>
    </div>
    {files && <NewProjectModal homes={homes} here={here} connecting={connecting} initialFiles={files} empty={firstProject} notice={notice} local={local}
      onClose={() => setFiles(undefined)} />}
  </>;
}
