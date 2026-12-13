import type { ResearchContext } from "./api";

// Keep the preview aligned with research_context_markdown in backend/services/research_context.py.
const purpose = "# Genie Research Context for Probe Scouting\n\n## Purpose\n\nUse this as background when screening AI newsletter emails for possible Genie probes.\n\nIt tells you:\n\n- what Genie has already investigated;\n- what kinds of technical developments tend to catch our attention; and\n- which areas are currently higher priority.\n\nThe priority areas are **not a whitelist**. A strong, hands-on GenAI engineering topic outside them may still be selected.";

export function researchContextMarkdown(context: Pick<ResearchContext, "probes" | "artifacts" | "priority_areas" | "not_useful">) {
  const lines = [purpose, "", "# Previous Genie probes and hands-on investigations", ""];
  context.probes.forEach((probe, index) => {
    lines.push(`## ${index + 1}. ${probe.title || "Untitled"}`, "");
    if (probe.probe_date) lines.push(`Date: ${probe.probe_date}`, "");
    if (probe.description) lines.push(probe.description, "");
  });
  lines.push(
    "# Related Genie artifacts the scout should know about", "",
    "These were not necessarily published as numbered probes, but they represent existing Genie work and may affect novelty or suggest extensions.", "",
  );
  for (const artifact of context.artifacts) {
    lines.push(`## ${artifact.title || "Untitled"}`, "");
    if (artifact.description) lines.push(artifact.description, "");
  }
  lines.push(
    "# Current higher-priority research areas", "",
    "A candidate that clearly belongs to one of these areas should be tagged **High Priority Research Area** when it also has a plausible hands-on investigation path.", "",
  );
  for (const priority of context.priority_areas) {
    lines.push(`## ${priority.name || "Untitled"}`, "");
    if (priority.description) lines.push(priority.description, "");
  }
  lines.push("# What is generally not useful", "", "Do not select material merely because it concerns:", "");
  for (const exclusion of context.not_useful) {
    if (exclusion.text) lines.push(`- ${exclusion.text};`);
  }
  lines.push("", "A newsletter item can still contain a relevant technical candidate inside an otherwise irrelevant section. Extract the technical item and ignore the rest.");
  return lines.join("\n");
}
