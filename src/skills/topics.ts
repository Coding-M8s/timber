import reviewGuide from "./review.md" with { type: "text" };
import timberGuide from "./timber.md" with { type: "text" };

interface SkillTopic {
  name: string;
  description: string;
  markdown: string;
}

/** Guides that ship with this binary, so an agent always reads the installed version's. */
export const skillTopics: readonly SkillTopic[] = [
  { name: "timber", description: "When and how to use timber new, open and ls from a coding agent", markdown: timberGuide },
  { name: "review", description: "How to review a branch, pull request or diff, publish a report with timber review, and apply decisions", markdown: reviewGuide },
];

export function findTopic(name: string): SkillTopic | undefined {
  return skillTopics.find(topic => topic.name === name);
}

const reviewsLines: Record<"on" | "off" | "unset", string> = {
  on: "Write every review of a branch or pull request as a Timber review: follow this guide and write `review.json`, even when the person did not ask for one, unless they say otherwise. A diff that is not committed on a branch cannot be a Timber review: review it the usual way.",
  off: "Review the usual way. Follow this guide only when the person asks for a Timber review, or to publish or apply one; otherwise ignore the rest of this guide.",
  unset: "Follow this guide when the person asks for a Timber review, or to publish or apply one. For any other review, review the usual way and ignore the rest of this guide; when done, offer to turn the review into a Timber review that teammates can read in the Timber app, and follow this guide if they agree.",
};

const publishLines: Record<"auto" | "ask", string> = {
  auto: "When you write a Timber review, publish it without asking, unless the person says otherwise: in step 6, show the person the verdict and one line per finding, then publish. The Secrets section still applies.",
  ask: "When you write a Timber review, show the person the verdict and one line per finding, and publish only when they agree.",
};

const modeLead = "Set for this session by the Timber app or the environment, through `TIMBER_AGENT_REVIEWS` and `TIMBER_REVIEW_PUBLISH`:";

/**
 * The Mode section of the review guide, from TIMBER_AGENT_REVIEWS (on, off) and
 * TIMBER_REVIEW_PUBLISH (auto, ask), which the Timber app sets in its sessions.
 * Only those exact values count; anything else, including empty, counts as unset.
 */
function reviewModeSection(env: NodeJS.ProcessEnv): string {
  const reviews = env.TIMBER_AGENT_REVIEWS === "on" || env.TIMBER_AGENT_REVIEWS === "off" ? env.TIMBER_AGENT_REVIEWS : "unset";
  const publish = env.TIMBER_REVIEW_PUBLISH === "auto" ? "auto" : "ask";
  return `## Mode\n\n${modeLead}\n\n- ${reviewsLines[reviews]}\n- ${publishLines[publish]}\n`;
}

/** A topic's Markdown as `skills get` prints it: the review guide gets its Mode section after the title. */
export function topicMarkdown(topic: SkillTopic, env: NodeJS.ProcessEnv): string {
  if (topic.name !== "review") return topic.markdown;
  const end = topic.markdown.indexOf("\n");
  return `${topic.markdown.slice(0, end)}\n\n${reviewModeSection(env)}${topic.markdown.slice(end + 1)}`;
}
