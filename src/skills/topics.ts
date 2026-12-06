import timberGuide from "./timber.md" with { type: "text" };

interface SkillTopic {
  name: string;
  description: string;
  markdown: string;
}

/** Guides that ship with this binary, so an agent always reads the installed version's. */
export const skillTopics: readonly SkillTopic[] = [
  { name: "timber", description: "When and how to use timber new, open and ls from a coding agent", markdown: timberGuide },
];

export function findTopic(name: string): SkillTopic | undefined {
  return skillTopics.find(topic => topic.name === name);
}
