type FilterTab = "review" | "marked" | "search" | "uncategorised";

export function readFilterPreferences(tab: FilterTab): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(`ainewsscout.filters.${tab}`) ?? "null");
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // Treat unavailable storage or an invalid value as an empty preference.
  }
  return {};
}

export function saveFilterPreferences(tab: FilterTab, values: Record<string, unknown>) {
  try {
    window.localStorage.setItem(`ainewsscout.filters.${tab}`, JSON.stringify(values));
  } catch {
    // Keep the current view usable when browser storage is unavailable.
  }
}

export function savedStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function savedText(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function savedDate(value: unknown): string {
  const text = savedText(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return "";
  const date = new Date(text);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === text ? text : "";
}
