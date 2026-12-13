import type { SkillCommand } from "../../stores/skills";
import { Icon } from "../ui/primitives";
import { skillDisplayLabel } from "./skillSuggestions";

interface SuggestedSkillsProps {
  skills: readonly SkillCommand[];
  totalSkills: number;
  onPick(skill: SkillCommand): void;
  onBrowseAll(): void;
  onDismiss(): void;
}

/**
 * Quiet starter skill pills above the message box for first-time editors who haven't used Scarlet yet.
 * Picking one puts `/name ` into the box ready to send or customize; "All skills" opens the `/` list.
 */
export function SuggestedSkills({ skills, totalSkills, onPick, onBrowseAll, onDismiss }: SuggestedSkillsProps) {
  if (!skills.length) return null;
  return (
    <section className="composer-suggestions" aria-label="Suggested skills to try">
      <div className="composer-suggestions-list">
        {skills.map(skill => (
          <button
            key={skill.id}
            type="button"
            className="composer-suggestion"
            title={skill.description ? `/${skill.name} — ${skill.description}` : `Try /${skill.name}`}
            onClick={() => onPick(skill)}
          >
            {skillDisplayLabel(skill)}
          </button>
        ))}
        {totalSkills > 0 && (
          <button
            type="button"
            className="composer-suggestions-all"
            title="Browse all skills (/)"
            onClick={onBrowseAll}
          >
            All skills
            <Icon name="chevron" size={11} />
          </button>
        )}
      </div>
      <button
        type="button"
        className="composer-suggestions-dismiss"
        aria-label="Dismiss skill suggestions"
        title="Dismiss suggestions"
        onClick={onDismiss}
      >
        <Icon name="x" size={11} />
      </button>
    </section>
  );
}
