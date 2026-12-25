import { renderBriefTemplate } from "./brief-shared.ts";

/** The brief for a reader that gets only the visible text of the walkthrough page. */
export const coldReadBrief = (skillRoot: string, page: string) =>
  renderBriefTemplate(skillRoot, "cold-read", { slots: { page } });
