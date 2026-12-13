import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { SettingsSectionActions } from "./SettingsSectionActions";
import type { LearnSession } from "@scarlet/shared";
import { computerApi } from "../lib/computerApi";
import { relTime } from "../lib/format";
import { isActiveTask } from "../lib/taskRun";
import { useFileDropTarget } from "../lib/uiHooks";
import { useLearnStore } from "../stores/learn";
import { Dropdown, MenuItem } from "../components/shell/WorkspaceNavigation";
import { ConfirmDialog, EmptyState, ErrorState, Icon, Loading } from "../components/ui/primitives";

function sessionSummary(session: LearnSession): string {
  const bits: string[] = [];
  if (session.videos.length) bits.push(`${session.videos.length} ${session.videos.length === 1 ? "video" : "videos"}`);
  if (session.savedAt && session.name) bits.push(`Saved as @${session.name}`);
  else if (session.styleDraft.preview || session.skillDraft.instructions.trim()) bits.push("Draft ready");
  bits.push(relTime(session.updatedAt));
  return bits.join(" · ");
}

function LearnCardActions({ session }: { session: LearnSession }) {
  const remove = useLearnStore(s => s.remove);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const label = session.name ? `@${session.name}` : "this study";
  return (
    <>
      <div className="style-guide-actions">
        <Dropdown
          label={`Actions for ${label}`}
          align="right"
          width={144}
          button={<span className="btn-icon" title="Study actions"><Icon name="more" size={18} /></span>}
        >
          {close => (
            <>
              <MenuItem to={`/settings/learn/${session.id}`}>Open</MenuItem>
              <MenuItem danger onClick={() => { close(); setConfirmDelete(true); }}>Delete</MenuItem>
            </>
          )}
        </Dropdown>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete study “${session.name || "Untitled"}”?`}
        body="Removes the reference videos and draft from Learn. Any Style or Skill you already saved stays in your library."
        confirmLabel="Delete"
        danger
        onConfirm={async () => {
          const { edits } = await computerApi().learnSession(session.id);
          if (edits?.some(e => isActiveTask(e.state))) throw new Error("Wait for Scarlet to finish studying.");
          await remove(session.id);
        }}
      />
    </>
  );
}

export function LearnPage() {
  const navigate = useNavigate();
  const sessions = useLearnStore(s => s.sessions);
  const status = useLearnStore(s => s.status);
  const error = useLearnStore(s => s.error);
  const load = useLearnStore(s => s.load);

  useEffect(() => {
    if (status === "idle") void load();
  }, [status, load]);

  const handleFiles = (items: Array<{ path: string }>) => {
    if (!items.length) return;
    navigate("/settings/learn/new", { state: { initialFiles: items } });
  };

  const { over: dropping, dropProps } = useFileDropTarget(
    paths => handleFiles(paths.map(path => ({ path }))),
  );

  if ((status === "idle" || status === "loading") && !sessions.length) return <Loading label="Loading Learn studies…" />;
  if (status === "error" && !sessions.length) return <ErrorState title="Couldn’t load Learn studies" body={error ?? undefined} onRetry={() => void load()} />;

  return (
    <section aria-label="Learn" className={`style-guides-drop-shell ${dropping ? "is-dropping" : ""}`}>
      <div {...dropProps} className="relative">
        <SettingsSectionActions>
          <Link className="btn-primary" to="/settings/learn/new">
            <Icon name="plus" size={12} /> New study
          </Link>
        </SettingsSectionActions>
        <p className="mb-4 text-muted">
          Drop reference videos or paste links so Scarlet can study their look and pacing into a linked Style and Skill.
        </p>

        {sessions.length === 0 ? (
          <EmptyState
            icon="film"
            title="No studies yet"
            body="Drop 1–3 reference videos here, or start a new study and paste a YouTube link."
            action={
              <Link className="btn-primary" to="/settings/learn/new">
                <Icon name="plus" size={12} /> New study
              </Link>
            }
          />
        ) : (
          <div className="style-guides-grid">
            {sessions.map(session => {
              const previewUrl = session.styleDraft.preview
                ? computerApi().learnPreviewUrl(session.id, session.styleDraft.preview.updatedAt)
                : session.videos.find(v => v.posterUpdatedAt)
                  ? computerApi().learnVideoPosterUrl(
                    session.id,
                    session.videos.find(v => v.posterUpdatedAt)!.id,
                    session.videos.find(v => v.posterUpdatedAt)!.posterUpdatedAt,
                  )
                  : undefined;
              return (
                <div key={session.id} className={previewUrl ? "style-guide-entry" : "style-guide-entry is-draft"}>
                  <Link to={`/settings/learn/${session.id}`} className="style-guide-card">
                    <div className="style-guide-thumb">
                      {previewUrl ? (
                        <img
                          src={previewUrl}
                          alt={`Preview of ${session.name || "Untitled study"}`}
                          loading="lazy"
                        />
                      ) : (
                        <span className="style-guide-thumb-empty">{session.videos.length ? "No preview yet" : "No videos yet"}</span>
                      )}
                    </div>
                    <div className="style-guide-card-body">
                      <div className="style-guide-card-head">
                        <span className="style-guide-slug">{session.name || "Untitled"}</span>
                        {session.savedAt && <span className="style-guide-default-badge">Saved</span>}
                      </div>
                      <p className="style-guide-desc">
                        {session.styleDraft.description || session.skillDraft.description || "Drop videos or paste a link to study."}
                      </p>
                      <div className="style-guide-card-meta">{sessionSummary(session)}</div>
                    </div>
                  </Link>
                  <LearnCardActions session={session} />
                </div>
              );
            })}
          </div>
        )}

        {dropping && (
          <div className="sg-drop-overlay" aria-hidden="true">
            Drop reference videos to start a new Learn study
          </div>
        )}
      </div>
    </section>
  );
}
