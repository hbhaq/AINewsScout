import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { compareDates, dateRangeError, defaultAiSearchRange, todayISO, type NewsletterBounds } from "./dates";
import {
  api as railwayApi,
  setStoredToken,
  type AuthStatus,
  type Candidate,
  type Category,
  type EmailDetail,
  type IdeaSearch,
  type IdeaSearchDetail,
  type Job,
  type LlmLogDetail,
  type LlmLogSummary,
  type ResearchContext,
  type ResearchItem,
  type ResearchNotUseful,
  type ResearchPriority,
  type Role,
  type SearchHit,
  type SearchPreview,
  type SettingsStatus,
  type Stats,
} from "./api";
import { candidatePageSize, firebaseApi, readCandidateCategoryIds, readMarkedCategoryCounts, readQueueOverview, searchDatabaseCandidates, watchCandidates, watchCategories, watchJob, watchSearch, watchSettings, type CandidateScope } from "./firebaseApi";
import { firebaseMode, firebaseSignOut, roleAssignments, saveRoleAssignment, signInWithGoogle, watchOwnRoleAssignment, type AssignedRole, type RoleAssignment } from "./firebaseClient";
import { MarkdownBody, MarkdownInline } from "./markdown";
import { readFilterPreferences, saveFilterPreferences, savedDate, savedStrings, savedText } from "./filterPreferences";
import {
  UNCATEGORISED,
  allCategoriesOn,
  categoryKey,
  filterCandidates,
  filterMarkedCandidates,
  filtersAreDefault,
  hideAllCategories,
  isCategoryOn,
  isMarked,
  onCategoryCount,
  showAllCategories,
  toggleCategoryVisibility,
  type FilterState,
  type MarkView,
  type TagFilter,
} from "./filters";
import {
  countByRelevance,
  filterHits,
  isSearchRunning,
  relevanceLabel,
  searchProgress,
  searchRangeLabel,
  searchScopeLabel,
  searchStatusLine,
  searchWhenLabel,
  sortSearchesNewestFirst,
  type HitView,
} from "./search";

const api = firebaseMode ? firebaseApi : railwayApi;

type ReviewFilters = Omit<FilterState, "search" | "searchAllDb">;
type KeywordSearch = { text: string; allCandidates: boolean; matches: Candidate[] | null };

function defaultReviewFilters(): ReviewFilters {
  return {
    tagFilters: new Set(),
    markFilters: new Set(),
    hiddenCats: showAllCategories(),
    dateFrom: "",
    dateTo: "",
  };
}

const sortOptions = {
  review: ["newest", "oldest", "priority"],
  marked: ["marked-newest", "marked-oldest", "newsletter-newest", "newsletter-oldest"],
  search: ["newest", "oldest", "direct"],
} as const;

function useSortPreference<T extends keyof typeof sortOptions>(tab: T) {
  type Sort = (typeof sortOptions)[T][number];
  const options = sortOptions[tab];
  const key = `ainewsscout.sort.${tab}`;
  function isSort(value: string | null): value is Sort {
    return value !== null && options.some((option) => option === value);
  }
  const [sort, setSort] = useState<Sort>(() => {
    try {
      const saved = window.localStorage.getItem(key);
      if (isSort(saved)) return saved;
    } catch {
      // Browser storage can be unavailable.
    }
    return options[0];
  });

  function chooseSort(value: string) {
    if (!isSort(value)) return;
    setSort(value);
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // The control still works when storage is unavailable.
    }
  }

  return [sort, chooseSort] as const;
}

const emptyCandidates: Candidate[] = [];
const emptyKeywordSearch: KeywordSearch = { text: "", allCandidates: false, matches: null };

const TAG_OPTIONS: { id: TagFilter; label: string }[] = [
  { id: "high-priority", label: "High priority" },
  { id: "strong", label: "Strong" },
  { id: "possible", label: "Possible" },
];

type TabId = "review" | "marked" | "search" | "admin";

const TABS: { id: TabId; label: string; sub: string; adminOnly?: boolean }[] = [
  {
    id: "review",
    label: "Important items extracted from emails",
    sub: "What GPT pulled out of each newsletter",
  },
  {
    id: "marked",
    label: "Review marked items",
    sub: "Items marked important or shortlisted for a probe",
  },
  {
    id: "search",
    label: "AI search",
    sub: "Ask a question across full newsletters",
  },
  {
    id: "admin",
    label: "Admin",
    sub: "Research context and categories",
    adminOnly: true,
  },
];

function num(p: Record<string, unknown>, key: string): number {
  const v = p[key];
  return typeof v === "number" ? v : Number(v) || 0;
}

function str(p: Record<string, unknown>, key: string): string {
  const v = p[key];
  return typeof v === "string" ? v : "";
}

function parseApiTime(iso: string): number {
  if (!iso) return NaN;
  const trimmed = iso.trim();
  if (/[zZ]$/.test(trimmed) || /[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    return new Date(trimmed).getTime();
  }
  return new Date(`${trimmed}Z`).getTime();
}

function elapsed(fromIso: string, now: number) {
  const start = parseApiTime(fromIso);
  if (!Number.isFinite(start)) return "0s";
  const s = Math.max(0, Math.floor((now - start) / 1000));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m ${r}s`;
  }
  return m ? `${m}m ${r}s` : `${r}s`;
}

function formatMarkedDate(iso: string) {
  const ms = parseApiTime(iso);
  if (!Number.isFinite(ms)) return "";
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function formatOverviewDate(iso: string) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function countByCategory(candidates: Candidate[]): Record<string, number> {
  const counts: Record<string, number> = { [UNCATEGORISED]: 0 };
  for (const c of candidates) {
    if (c.deleted) continue;
    const key = categoryKey(c.category_id);
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function truncate(text: string, n = 80) {
  const t = text.trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

/** The daily pull hour, written the way a clock reads it. */
function syncHourLabel(hour: number, timeZone?: string) {
  const h = Number.isFinite(hour) ? ((Math.trunc(hour) % 24) + 24) % 24 : 0;
  const suffix = h < 12 ? "am" : "pm";
  const twelve = h % 12 === 0 ? 12 : h % 12;
  const zone = timeZone === "Asia/Karachi" ? " PKT" : timeZone === "UTC" ? " UTC" : "";
  return `${twelve}${suffix}${zone}`;
}

function remainingEstimate(current: number, total: number) {
  if (total <= 0) return "";
  const emailsLeft = current < 1 ? total : Math.max(0, total - current + 1);
  if (emailsLeft <= 0) return "";
  const lo = emailsLeft * 2;
  const hi = emailsLeft * 3;
  return lo === hi ? `About ${lo} min remaining` : `About ${lo}–${hi} min remaining`;
}

function toggleInSet<T>(set: Set<T>, value: T): Set<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

function NewCategoryForm({
  onSave,
  onCancel,
}: {
  onSave: (name: string) => Promise<unknown>;
  onCancel?: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="new-cat-form"
      onSubmit={async (e) => {
        e.preventDefault();
        const trimmed = name.trim();
        if (!trimmed || busy) return;
        setBusy(true);
        try {
          await onSave(trimmed);
          setName("");
        } finally {
          setBusy(false);
        }
      }}
    >
      <input
        autoFocus
        value={name}
        onChange={(e) => setName(e.target.value)}
        placeholder="New category name"
        disabled={busy}
        aria-label="New category name"
      />
      <button type="submit" disabled={busy || !name.trim()}>
        Add
      </button>
      {onCancel && (
        <button type="button" className="btn-quiet" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      )}
    </form>
  );
}

function ConfirmDialog({
  title,
  body,
  confirmLabel,
  onConfirm,
  onCancel,
}: {
  title: string;
  body: string;
  confirmLabel: string;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <>
      <div
        className="email-backdrop"
        onClick={() => {
          if (!busy) onCancel();
        }}
      />
      <div className="comment-modal confirm-dialog" role="dialog" aria-modal="true">
        <h2>{title}</h2>
        <p className="meta">{body}</p>
        <div className="comment-form-actions">
          <button
            type="button"
            className="btn-primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await onConfirm();
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Working…" : confirmLabel}
          </button>
          <button type="button" className="btn-quiet" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        </div>
      </div>
    </>
  );
}

function CommentBox({
  value,
  onSave,
  onCancel,
  placeholder,
}: {
  value: string;
  onSave: (text: string) => Promise<unknown>;
  onCancel: () => void;
  placeholder: string;
}) {
  const [text, setText] = useState(value);
  const [busy, setBusy] = useState(false);

  async function save() {
    if (busy) return;
    setBusy(true);
    try {
      await onSave(text.trim());
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="comment-form"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <textarea
        autoFocus
        rows={2}
        value={text}
        disabled={busy}
        placeholder={placeholder}
        aria-label="Your comment"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel();
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
        }}
      />
      <div className="comment-form-actions">
        <button type="submit" disabled={busy}>
          Save comment
        </button>
        <button type="button" className="btn-quiet" onClick={onCancel} disabled={busy}>
          {value ? "Cancel" : "Skip"}
        </button>
      </div>
    </form>
  );
}

/** Category dropdown that can also create a category on the spot (admin). */
function CategoryPicker({
  c,
  categories,
  onPatch,
  onAddCategory,
  canEdit = true,
  canAdmin = false,
}: {
  c: Candidate;
  categories: Category[];
  onPatch: (id: number, body: Record<string, unknown>) => Promise<boolean>;
  onAddCategory: (name: string) => Promise<Category>;
  canEdit?: boolean;
  canAdmin?: boolean;
}) {
  const [adding, setAdding] = useState(false);
  const options = categories.filter(
    (cat) => !cat.deprecated || cat.id === c.category_id,
  );

  if (!canEdit) {
    return (
      <span className="category-readonly" title={c.category_name || "Uncategorised"}>
        {c.category_name || "Uncategorised"}
      </span>
    );
  }

  if (adding && canAdmin) {
    return (
      <NewCategoryForm
        onSave={async (name) => {
          try {
            const cat = await onAddCategory(name);
            await onPatch(c.id, { category_id: cat.id });
            setAdding(false);
          } catch {
            // The message is already on screen; keep the form open to retry.
          }
        }}
        onCancel={() => setAdding(false)}
      />
    );
  }
  return (
    <select
      value={c.category_id ?? ""}
      aria-label="Category"
      onChange={async (e) => {
        if (e.target.value === "__new__") {
          setAdding(true);
          return;
        }
        if (!e.target.value) await onPatch(c.id, { clear_category: true });
        else await onPatch(c.id, { category_id: Number(e.target.value) });
      }}
    >
      <option value="">Uncategorised</option>
      {options.map((cat) => (
        <option key={cat.id} value={cat.id}>
          {cat.name}
          {cat.deprecated ? " (deprecated)" : ""}
        </option>
      ))}
      {canAdmin && <option value="__new__">+ Add new category…</option>}
    </select>
  );
}

/** The saved comment, with a way into the editor. */
function CommentDisplay({
  c,
  onEdit,
  canEdit = true,
}: {
  c: Candidate;
  onEdit: () => void;
  canEdit?: boolean;
}) {
  if (c.notes) {
    return (
      <div className="comment">
        <p className="field-label">User comment:</p>
        <p className="comment-text">{c.notes}</p>
        {canEdit && (
          <button type="button" className="linkish" onClick={onEdit}>
            Edit comment
          </button>
        )}
      </div>
    );
  }
  if (!canEdit || !isMarked(c)) return null;
  return (
    <button type="button" className="linkish add-comment" onClick={onEdit}>
      Add a comment
    </button>
  );
}

/**
 * Comments are collected in a dialog rather than on the card, because marking an
 * item can leave the unprocessed queue immediately, taking an inline editor with it.
 */
function CommentPrompt({
  c,
  categories,
  onPatch,
  onAddCategory,
  onSave,
  onClose,
  canAdmin = false,
  prompt,
}: {
  c: Candidate;
  categories: Category[];
  onPatch: (id: number, body: Record<string, unknown>) => Promise<boolean>;
  onAddCategory: (name: string) => Promise<Category>;
  onSave: (text: string) => Promise<unknown>;
  onClose: () => void;
  canAdmin?: boolean;
  prompt: "important" | "probe";
}) {
  return (
    <>
      <div className="email-backdrop" onClick={onClose} />
      <div className="comment-modal">
        <h2>{c.notes ? "Edit your comment" : "Add a comment"}</h2>
        <p className="meta">{c.topic}</p>

        {/* The category saves on its own, so the reminder still works if the
            comment is skipped. */}
        <div className={`prompt-category ${c.category_id ? "" : "missing"}`}>
          {c.category_id ? (
            <span className="prompt-category-label">Category</span>
          ) : (
            <span className="prompt-category-label">You forgot to add a category</span>
          )}
          <CategoryPicker
            c={c}
            categories={categories}
            onPatch={onPatch}
            onAddCategory={onAddCategory}
            canAdmin={canAdmin}
          />
        </div>

        <CommentBox
          value={c.notes}
          onSave={onSave}
          onCancel={onClose}
          placeholder={
            prompt === "probe"
              ? "Why is this worth a probe? (optional)"
              : "Why is this important? (optional)"
          }
        />
      </div>
    </>
  );
}

function CheckMenu({
  id,
  label,
  summary,
  openId,
  setOpenId,
  children,
}: {
  id: string;
  label: string;
  summary?: string;
  openId: string | null;
  setOpenId: (id: string | null) => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const open = openId === id;
  useEffect(() => {
    if (!open) return;
    function onDoc(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpenId(null);
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open, setOpenId]);
  return (
    <div className="check-menu" ref={ref}>
      <button
        type="button"
        className={`menu-btn ${open ? "open" : ""} ${summary ? "has-filters" : ""}`}
        onClick={() => setOpenId(open ? null : id)}
        aria-expanded={open}
      >
        {label}
        {summary ? ` · ${summary}` : ""}
      </button>
      {open && <div className="menu-panel">{children}</div>}
    </div>
  );
}

function CategoryFilterMenu({
  id, categories, counts, hidden, setHidden, openId, setOpenId, onAddCategory,
}: {
  id: string;
  categories: Category[];
  counts?: Record<string, number>;
  hidden: Set<string>;
  setHidden: (next: Set<string>) => void;
  openId: string | null;
  setOpenId: (next: string | null) => void;
  onAddCategory?: (name: string) => Promise<Category>;
}) {
  const allChecked = allCategoriesOn(hidden, categories);
  const choices = [
    ...categories.map((category) => ({ key: String(category.id), name: category.name })),
    { key: UNCATEGORISED, name: "Uncategorised" },
  ];

  return (
    <CheckMenu
      id={id}
      label="Categories"
      summary={allChecked ? undefined : String(onCategoryCount(hidden, categories))}
      openId={openId}
      setOpenId={setOpenId}
    >
      <label className="menu-check">
        <input
          type="checkbox"
          checked={allChecked}
          onChange={(event) => setHidden(event.target.checked ? showAllCategories() : hideAllCategories(categories))}
        />
        All categories
      </label>
      {choices.map(({ key, name }) => (
        <label key={key} className="menu-check">
          <input
            type="checkbox"
            checked={isCategoryOn(hidden, key)}
            onChange={(event) => setHidden(toggleCategoryVisibility(hidden, key, event.target.checked))}
          />
          {name}{counts ? ` (${counts[key] ?? 0})` : ""}
        </label>
      ))}
      {onAddCategory && <NewCategoryForm onSave={onAddCategory} />}
    </CheckMenu>
  );
}

export default function App() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [candidateLimit, setCandidateLimit] = useState(candidatePageSize);
  const [reviewSort, setReviewSort] = useSortPreference("review");
  const [uncategorisedOnly, setUncategorisedOnly] = useState(
    () => readFilterPreferences("uncategorised").active === true,
  );
  const [categoryRevision, setCategoryRevision] = useState(0);
  const [loadedCandidateScope, setLoadedCandidateScope] = useState<string | null>(null);
  const [candidateError, setCandidateError] = useState("");
  const [categories, setCategories] = useState<Category[]>([]);
  const [settings, setSettings] = useState<SettingsStatus | null>(null);
  const [view, setView] = useState<TabId>("review");
  const [role, setRole] = useState<Role>("locked");
  const [authMeta, setAuthMeta] = useState<AuthStatus | null>(null);
  const [signInOpen, setSignInOpen] = useState(false);
  const [savedReview] = useState(() => readFilterPreferences("review"));
  const [appliedReview, setAppliedReview] = useState<ReviewFilters>(() => {
    const start = savedDate(savedReview.dateFrom);
    const end = savedDate(savedReview.dateTo);
    const invalidRange = dateRangeError(start, end, null);
    const tags = savedStrings(savedReview.tagFilters);
    return {
      ...defaultReviewFilters(),
      dateFrom: invalidRange ? "" : start,
      dateTo: invalidRange ? "" : end,
      tagFilters: new Set(TAG_OPTIONS.map(({ id }) => id).filter((id) => tags.includes(id))),
      hiddenCats: new Set(savedStrings(savedReview.hiddenCats)),
    };
  });
  const [appliedKeyword, setAppliedKeyword] = useState<KeywordSearch>(() => ({
    text: savedText(savedReview.keyword),
    allCandidates: savedReview.searchAllDb === true,
    matches: null,
  }));
  const [tagFilters, setTagFilters] = useState(appliedReview.tagFilters);
  const [search, setSearch] = useState(appliedKeyword.text);
  const [searchAllDb, setSearchAllDb] = useState(appliedKeyword.allCandidates);
  const [dateFrom, setDateFrom] = useState(appliedReview.dateFrom);
  const [dateTo, setDateTo] = useState(appliedReview.dateTo);
  const [hiddenCats, setHiddenCats] = useState(appliedReview.hiddenCats);
  const [keywordPending, setKeywordPending] = useState(false);
  const [keywordError, setKeywordError] = useState("");
  const keywordRequest = useRef<AbortController | null>(null);
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [job, setJob] = useState<Job | null>(null);
  const [syncSubmitting, setSyncSubmitting] = useState(false);
  const [dismissedJobId, setDismissedJobId] = useState<number | null>(null);
  const [commentFor, setCommentFor] = useState<{
    candidate: Candidate;
    prompt: "important" | "probe";
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<Candidate | null>(null);
  const [email, setEmail] = useState<EmailDetail | null>(null);
  const [emailExcerpt, setEmailExcerpt] = useState("");
  const [emailLoading, setEmailLoading] = useState(false);
  const emailRequest = useRef(0);
  const emailCloseButton = useRef<HTMLButtonElement>(null);
  const [now, setNow] = useState(Date.now());
  const lastProgressLoad = useRef("");

  const load = useCallback(async () => {
    const auth = await api.authStatus();
    setAuthMeta(auth);
    setRole(auth.role);
    if (auth.role === "locked") {
      keywordRequest.current?.abort();
      setAppliedKeyword((previous) => previous.matches ? { ...previous, matches: null } : previous);
      setKeywordPending(false);
      setStats(null);
      setCategories([]);
      setCandidates([]);
      setLoadedCandidateScope(null);
      setSettings(null);
      return;
    }
    const [s, cats, cands] = await Promise.all([
      api.stats(),
      firebaseMode ? Promise.resolve(null) : api.categories(),
      firebaseMode ? Promise.resolve(null) : api.candidates({ status: "all" }),
    ]);
    setStats(s);
    if (cats) setCategories(cats);
    if (cands) setCandidates(cands);
    if (!firebaseMode) {
      try {
        setSettings(await api.settings());
      } catch (e) {
        setError((e as Error).message);
      }
    }
    try {
      const active = await api.activeJob();
      if (active && (active.status === "queued" || active.status === "running")) {
        setJob((prev) => prev ?? active);
      }
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    api
      .authStatus()
      .then((auth) => {
        setAuthMeta(auth);
        setRole(auth.role);
        if (auth.role === "locked") setSignInOpen(true);
      })
      .catch(() => undefined);
  }, []);

  const canEdit = role === "analyst" || role === "admin";
  const canAdmin = role === "admin";
  const isLocked = role === "locked";

  useEffect(() => {
    if (isLocked) return;
    saveFilterPreferences("review", {
      dateFrom: appliedReview.dateFrom,
      dateTo: appliedReview.dateTo,
      tagFilters: [...appliedReview.tagFilters],
      hiddenCats: [...appliedReview.hiddenCats],
      keyword: appliedKeyword.text,
      searchAllDb: appliedKeyword.allCandidates,
    });
  }, [appliedReview, appliedKeyword.text, appliedKeyword.allCandidates, isLocked]);

  useEffect(() => {
    if (canAdmin) saveFilterPreferences("uncategorised", { active: uncategorisedOnly });
  }, [canAdmin, uncategorisedOnly]);

  const closeEmail = useCallback(() => {
    emailRequest.current += 1;
    setEmail(null);
    setEmailExcerpt("");
    setEmailLoading(false);
  }, []);

  const googleSignedIn = authMeta?.google_signed_in;
  const assignedRole = authMeta?.assigned_role;
  useEffect(() => {
    if (!firebaseMode || !googleSignedIn) return;
    return watchOwnRoleAssignment((next) => {
      if (next === assignedRole) return;
      closeEmail();
      setCommentFor(null);
      setPendingDelete(null);
      setSignInOpen(false);
      if (next && next !== role) setView((current) => current === "admin" ? "review" : current);
      void load().catch((error: Error) => setError(error.message));
    });
  }, [googleSignedIn, assignedRole, closeEmail, load, role]);

  async function handleUnlock(token: string) {
    const auth = await api.unlock(token);
    if (!firebaseMode) setStoredToken(token.trim());
    else {
      closeEmail();
      setJob(null);
      setCommentFor(null);
      setPendingDelete(null);
    }
    setAuthMeta(auth);
    setRole(auth.role);
    setSignInOpen(false);
    setError("");
    await load();
  }

  async function handleGoogleSignIn() {
    const auth = await signInWithGoogle();
    setAuthMeta(auth);
    setRole(auth.role);
    setError("");
    if (auth.role !== "locked") await load();
  }

  async function handleSignOut() {
    if (firebaseMode) {
      try {
        await firebaseSignOut();
      } catch (e) {
        setError((e as Error).message);
        return;
      }
    } else {
      setStoredToken("");
    }
    keywordRequest.current?.abort();
    setAppliedKeyword(emptyKeywordSearch);
    setKeywordPending(false);
    setKeywordError("");
    setCandidateLimit(candidatePageSize);
    setLoadedCandidateScope(null);
    setCandidateError("");
    closeEmail();
    setJob(null);
    setCommentFor(null);
    setPendingDelete(null);
    setRole("locked");
    setAuthMeta(null);
    setError("");
    setStats(null);
    setCategories([]);
    setCandidates([]);
    setSettings(null);
    if (view === "admin") setView("review");
    setSignInOpen(true);
    api
      .authStatus()
      .then((auth) => {
        setAuthMeta(auth);
        setRole(auth.role);
      })
      .catch(() => undefined);
  }

  const openEmail = useCallback(async (id: number, excerpt: string) => {
    const request = ++emailRequest.current;
    setEmailExcerpt(excerpt);
    setEmailLoading(true);
    setEmail(null);
    try {
      const opened = await api.email(id);
      if (emailRequest.current === request) setEmail(opened);
    } catch (error) {
      if (emailRequest.current === request) {
        setError((error as Error).message);
        setEmailExcerpt("");
      }
    } finally {
      if (emailRequest.current === request) setEmailLoading(false);
    }
  }, []);

  const emailOpen = !!email || emailLoading;
  useEffect(() => {
    if (!emailOpen) return;
    const opener = document.activeElement;
    emailCloseButton.current?.focus();
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") closeEmail();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [closeEmail, emailOpen]);

  useEffect(() => {
    load().catch((e: Error) => setError(e.message));
  }, [load]);

  useEffect(() => {
    if (!firebaseMode || isLocked) return;
    return watchCategories(setCategories, (error) => setError(error.message));
  }, [isLocked]);

  useEffect(() => {
    if (!firebaseMode || isLocked) return;
    return watchSettings(setSettings, (error) => setError(error.message));
  }, [isLocked]);

  const searchingAllDb = !!appliedKeyword.text && appliedKeyword.allCandidates;
  const { dateFrom: selectedFrom, dateTo: selectedTo } = appliedReview;
  const showUnprocessed = !searchingAllDb;
  const hasDatabaseMatches = searchingAllDb && appliedKeyword.matches !== null;
  const candidateScope = useMemo<CandidateScope>(() => {
    if (view === "marked") {
      return canAdmin && uncategorisedOnly ? "uncategorised-marked" : "marked";
    }
    if (searchingAllDb) return "review";
    return { from: selectedFrom, to: selectedTo, unprocessedOnly: true };
  }, [view, selectedFrom, selectedTo, canAdmin, uncategorisedOnly, searchingAllDb]);
  const candidateScopeKey = typeof candidateScope === "string"
    ? candidateScope
    : `${candidateScope.from}/${candidateScope.to}/${candidateScope.unprocessedOnly}`;
  const waitingForCandidates = firebaseMode && !(view === "review" && hasDatabaseMatches) && loadedCandidateScope !== candidateScopeKey;
  const scopedCandidates = waitingForCandidates ? emptyCandidates : candidates;

  useEffect(() => {
    if (!firebaseMode || isLocked || (view !== "review" && view !== "marked")) return;
    if (view === "review" && hasDatabaseMatches) return;
    setCandidateError("");
    return watchCandidates(categories, (rows) => {
      setCandidates(rows);
      setLoadedCandidateScope(candidateScopeKey);
      setCandidateError("");
    }, (error) => setCandidateError(error.message), candidateScope);
  }, [candidateScope, candidateScopeKey, categories, isLocked, hasDatabaseMatches, view]);

  const hasStats = stats !== null;
  const scopedCandidateCount = scopedCandidates.length;
  useEffect(() => {
    if (!firebaseMode || isLocked || !hasStats || view !== "review") return;
    let active = true;
    let refreshing = false;

    async function refreshQueueOverview() {
      if (document.visibilityState === "hidden" || refreshing) return;
      refreshing = true;
      try {
        const overview = await readQueueOverview();
        if (active) setStats((previous) => previous && { ...previous, ...overview });
      } catch {
        // Keep the last confirmed totals until the next successful refresh.
      } finally {
        refreshing = false;
      }
    }

    void refreshQueueOverview();
    const timer = window.setInterval(refreshQueueOverview, 60_000);
    document.addEventListener("visibilitychange", refreshQueueOverview);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshQueueOverview);
    };
  }, [hasStats, isLocked, scopedCandidateCount, view]);

  const jobBusy = !!job && (job.status === "queued" || job.status === "running");

  async function requestSync() {
    if (syncSubmitting || jobBusy) return;
    setError("");
    setDismissedJobId(null);
    if (settings && !settings.inbox_configured) {
      setError(firebaseMode ? "Connect the staging worker to sync the inbox." : "Set up the dedicated inbox in .env first.");
      return;
    }
    setSyncSubmitting(true);
    lastProgressLoad.current = "";
    try {
      setJob(await api.sync({ extract: true }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSyncSubmitting(false);
    }
  }

  useEffect(() => {
    if (!jobBusy) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [jobBusy]);

  useEffect(() => {
    if (!jobBusy || !job) return;
    const jobId = job.id;
    async function update(next: Job) {
      try {
        setJob((previous) =>
          previous?.id === next.id && next.status === "queued"
            ? { ...next, dispatch_status: next.dispatch_status ?? previous.dispatch_status }
            : next,
        );
        const p = next.progress || {};
        const key = [
          next.status,
          str(p, "phase"),
          num(p, "extracted") || num(p, "extract_extracted"),
          num(p, "empty") || num(p, "extract_empty"),
          num(p, "new_emails"),
        ].join(":");
        if (next.status === "done" || next.status === "failed") {
          load();
          return;
        }
        if (key !== lastProgressLoad.current) {
          lastProgressLoad.current = key;
          const phase = str(p, "phase");
          if (
            phase === "fetched" ||
            phase === "extracting" ||
            phase === "done" ||
            num(p, "extracted") ||
            num(p, "extract_extracted")
          ) {
            load().catch(() => undefined);
          }
        }
      } catch {
        /* ignore poll errors */
      }
    }
    if (firebaseMode) return watchJob(jobId, update, (error) => setError(error.message));
    const t = setInterval(() => api.job(jobId).then(update).catch(() => undefined), 1500);
    return () => clearInterval(t);
  }, [jobBusy, job?.id, load]);

  /** Returns false if the change did not stick, so callers do not act on it. */
  async function patch(id: number, body: Record<string, unknown>, onSaved?: (candidate: Candidate) => void): Promise<boolean> {
    try {
      const updated = await api.patchCandidate(id, body);
      if ("category_id" in body || body.clear_category) setCategoryRevision((revision) => revision + 1);
      setCandidates((prev) => prev.map((c) => (c.id === id ? updated : c)));
      setAppliedKeyword((prev) => prev.matches
        ? { ...prev, matches: prev.matches.map((candidate) => candidate.id === id ? updated : candidate) }
        : prev,
      );
      setCommentFor((prev) => prev?.candidate.id === id ? { ...prev, candidate: updated } : prev);
      onSaved?.(updated);
      api.stats().then(setStats).catch(() => undefined);
      setError("");
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  }

  async function addCategory(name: string) {
    try {
      const cat = await api.addCategory(name);
      setCategories((prev) => {
        if (prev.some((c) => c.id === cat.id)) return prev;
        return [...prev, cat].sort(
          (a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name),
        );
      });
      return cat;
    } catch (e) {
      setError((e as Error).message);
      throw e;
    }
  }

  const keywordActive = !!appliedKeyword.text;
  const newsletterBounds: NewsletterBounds | null =
    stats?.date_from && stats?.date_to
      ? { oldest: stats.date_from, newest: stats.date_to }
      : null;
  const reviewDateError = dateRangeError(dateFrom, dateTo, null);

  const reviewCandidates = useMemo(() => {
    if (!appliedKeyword.matches) return scopedCandidates;
    const updated = new Map(candidates.map((candidate) => [candidate.id, candidate]));
    return appliedKeyword.matches.map((candidate) => updated.get(candidate.id) ?? candidate);
  }, [candidates, scopedCandidates, appliedKeyword.matches]);
  const appliedFilters = useMemo(() => ({
    ...appliedReview,
    search: appliedKeyword.text,
    searchAllDb: appliedKeyword.allCandidates,
  }), [appliedReview, appliedKeyword.text, appliedKeyword.allCandidates]);
  const visible = useMemo(() => {
    const matches = filterCandidates(reviewCandidates, appliedFilters);
    return (showUnprocessed ? matches.filter((c) => !c.processed) : matches).sort((a, b) =>
      (reviewSort === "priority"
        ? TAG_OPTIONS.findIndex(({ id }) => a.tag_slug === id) - TAG_OPTIONS.findIndex(({ id }) => b.tag_slug === id)
        : 0) ||
      compareDates(a.date_iso, b.date_iso, reviewSort === "oldest" ? "oldest" : "newest") ||
      a.topic.localeCompare(b.topic) || a.id - b.id,
    );
  }, [reviewCandidates, appliedFilters, reviewSort, showUnprocessed]);

  const mainCards = visible.slice(0, candidateLimit);
  const defaultFilters = filtersAreDefault(appliedFilters, categories) && !keywordActive;

  function applyReviewFilters() {
    if (reviewDateError) return;
    if (searchingAllDb || keywordPending) resetKeywordSearch();
    setCandidateLimit(candidatePageSize);
    setAppliedReview((previous) => ({ ...previous, tagFilters, hiddenCats, dateFrom, dateTo }));
    setOpenMenu(null);
  }

  async function applyKeywordSearch() {
    setCandidateLimit(candidatePageSize);
    keywordRequest.current?.abort();
    setKeywordError("");
    const text = search.trim();
    if (!text || !searchAllDb || !firebaseMode) {
      setKeywordPending(false);
      setAppliedKeyword({ text, allCandidates: !!text && searchAllDb, matches: null });
      return;
    }

    const controller = new AbortController();
    keywordRequest.current = controller;
    setKeywordPending(true);
    try {
      const matches = await searchDatabaseCandidates(text, categories, controller.signal);
      setAppliedKeyword({ text, allCandidates: true, matches });
    } catch (error) {
      if (!controller.signal.aborted) setKeywordError((error as Error).message);
    } finally {
      if (!controller.signal.aborted) setKeywordPending(false);
    }
  }

  function resetKeywordSearch() {
    keywordRequest.current?.abort();
    setKeywordPending(false);
    setKeywordError("");
    setAppliedKeyword(emptyKeywordSearch);
    setSearch("");
    setSearchAllDb(false);
  }

  function resetReviewFilters() {
    resetKeywordSearch();
    setCandidateLimit(candidatePageSize);
    setAppliedReview(defaultReviewFilters());
    setTagFilters(new Set());
    setDateFrom("");
    setDateTo("");
    setHiddenCats(showAllCategories());
    setOpenMenu(null);
  }

  const showJob = job && job.id !== dismissedJobId;
  const categoryCounts = useMemo(() => countByCategory(candidates), [candidates]);
  const summaryCounts = useMemo(() => {
    if (firebaseMode) {
      return {
        important: stats?.important ?? "—",
        shortlisted: stats?.shortlisted ?? "—",
        marked: stats?.marked ?? null,
        unprocessed: stats?.unprocessed ?? "—",
      };
    }
    let important = 0;
    let shortlisted = 0;
    let marked = 0;
    let unprocessed = 0;
    for (const c of candidates) {
      if (c.deleted) continue;
      if (c.important) important += 1;
      if (c.shortlisted) shortlisted += 1;
      if (isMarked(c)) marked += 1;
      else unprocessed += 1;
    }
    return { important, shortlisted, marked, unprocessed };
  }, [candidates, stats]);
  const commentCandidate = commentFor?.candidate;
  function clearAppliedReviewFilter(kind: "dates" | "categories" | "keyword" | "tagFilters") {
    setCandidateLimit(candidatePageSize);
    if (kind === "dates") {
      setDateFrom("");
      setDateTo("");
      setAppliedReview((previous) => ({ ...previous, dateFrom: "", dateTo: "" }));
    } else if (kind === "categories") {
      setHiddenCats(showAllCategories());
      setAppliedReview((previous) => ({ ...previous, hiddenCats: showAllCategories() }));
    } else if (kind === "tagFilters") {
      setTagFilters(new Set());
      setAppliedReview((previous) => ({ ...previous, tagFilters: new Set() }));
    } else {
      resetKeywordSearch();
    }
  }

  const reviewChips = [
    ...(!searchingAllDb && (selectedFrom || selectedTo) ? [{
      key: "dates", label: `Date range: ${selectedFrom || "Any date"} to ${selectedTo || "Any date"}`,
    } as const] : []),
    ...(!searchingAllDb && !allCategoriesOn(appliedReview.hiddenCats, categories) ? [{
      key: "categories", label: `Categories: ${[...categories.map((category) => ({ key: String(category.id), name: category.name })),
        { key: UNCATEGORISED, name: "Uncategorised" }].filter(({ key }) => isCategoryOn(appliedReview.hiddenCats, key))
        .map(({ name }) => name).join(", ") || "None"}`,
    } as const] : []),
    ...(!searchingAllDb && appliedReview.tagFilters.size ? [{
      key: "tagFilters", label: `Priority: ${TAG_OPTIONS.filter(({ id }) => appliedReview.tagFilters.has(id)).map(({ label }) => label).join(", ")}`,
    } as const] : []),
    ...(keywordActive ? [{ key: "keyword", label: `Keyword: ${appliedKeyword.text}` } as const] : []),
  ];

  return (
    <div className="app-shell">
      {isLocked ? (
        <div className="locked-gate">
          <h1>AI News Newsletter Explorer</h1>
          <p>
            {firebaseMode
              ? authMeta?.google_signed_in
                ? authMeta.assigned_role === "revoked"
                  ? "Access for this Google account has been removed. Contact an admin."
                  : authMeta.assigned_role
                    ? `Enter the ${authMeta.assigned_role} token assigned to your Google account.`
                    : "Enter your Viewer, Analyst, or Admin token to continue."
                : "Sign in with Google, then enter your role token."
              : "This app is private. Paste a viewer, analyst, or admin token to continue."}
          </p>
          {error && <p className="err">{error}</p>}
          <SignInForm
            authMeta={authMeta}
            requireAccess
            onUnlock={handleUnlock}
            onGoogleSignIn={handleGoogleSignIn}
            onGoogleSignOut={handleSignOut}
            onCancel={undefined}
          />
        </div>
      ) : (
        <>
      <div className="app-chrome">
        <header className="app-header">
          <div>
            <h1>AI News Newsletter Explorer</h1>
            {role === "viewer" && (
              <p className="viewer-hint">Viewing only — sign in as analyst/admin to mark items or sync.</p>
            )}
          </div>
          <div className="header-right">
            <AuthChip
              role={role}
              onSignIn={() => setSignInOpen(true)}
              onSignOut={handleSignOut}
            />
            <InboxStatus settings={settings} />
          </div>
        </header>

        <nav className="tabs" role="tablist" aria-label="Sections">
          {TABS.filter((tab) => !tab.adminOnly || canAdmin).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={view === tab.id}
                className={`tab ${view === tab.id ? "on" : ""}`}
                onClick={() => {
                  setOpenMenu(null);
                  if (tab.id !== view) setCandidateLimit(candidatePageSize);
                  setView(tab.id);
                }}
              >
                <span className="tab-label">{tab.label}</span>
                <span className="tab-sub">{tab.sub}</span>
              </button>
          ))}
        </nav>

        {view === "review" && (
          <>
            <div className="overview-strip">
              <span className="overview-range">
                {stats?.date_from && stats?.date_to
                  ? `Available newsletters: ${formatOverviewDate(stats.date_from)} to ${formatOverviewDate(stats.date_to)}`
                  : stats?.emails
                    ? `Available newsletters: ${stats.emails} in the database`
                    : "Available newsletters: none yet"}
              </span>
              <span className="overview-stat">
                Shortlisted for probes: <strong>{summaryCounts.shortlisted}</strong>
              </span>
              <span className="overview-stat">
                Marked important: <strong>{summaryCounts.important}</strong>
              </span>
              <span className="overview-stat">
                Total marked: <strong>{summaryCounts.marked ?? "—"}</strong>
              </span>
              <span className="overview-stat">
                Unprocessed: <strong>{summaryCounts.unprocessed}</strong>
              </span>
            </div>

            <JobPanel
              settings={settings}
              job={showJob ? job : null}
              busy={syncSubmitting || jobBusy}
              error={error}
              now={now}
              canEdit={canEdit}
              onSignIn={() => setSignInOpen(true)}
              onSync={async () => {
                try {
                  await requestSync();
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
              onDismiss={() => job && setDismissedJobId(job.id)}
            />

            <div className="filter-bar">
              <CheckMenu
                id="filters"
                label="Filters"
                summary={tagFilters.size ? String(tagFilters.size) : undefined}
                openId={openMenu}
                setOpenId={setOpenMenu}
              >
                <p className="menu-heading">Model ranking</p>
                {TAG_OPTIONS.map((opt) => (
                  <label key={opt.id} className="menu-check">
                    <input
                      type="checkbox"
                      checked={tagFilters.has(opt.id)}
                      onChange={() => setTagFilters((prev) => toggleInSet(prev, opt.id))}
                    />
                    {opt.label}
                  </label>
                ))}
              </CheckMenu>
              <CategoryFilterMenu
                id="categories"
                categories={categories}
                counts={categoryCounts}
                hidden={hiddenCats}
                setHidden={setHiddenCats}
                openId={openMenu}
                setOpenId={setOpenMenu}
                onAddCategory={canAdmin ? addCategory : undefined}
              />
              <form
                className="review-filter-form"
                aria-label="Review filters"
                onSubmit={(event) => {
                  event.preventDefault();
                  applyReviewFilters();
                }}
              >
                <label className="date-mini">
                  From
                  <input
                    type="date"
                    value={dateFrom}
                    max={todayISO()}
                    onChange={(e) => setDateFrom(e.target.value)}
                  />
                </label>
                <label className="date-mini">
                  To
                  <input
                    type="date"
                    value={dateTo}
                    max={todayISO()}
                    onChange={(e) => setDateTo(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  className="btn-quiet"
                  onClick={resetReviewFilters}
                >
                  Clear
                </button>
                <button type="submit" className="btn-primary" aria-label="Search with review filters" disabled={!!reviewDateError}>
                  Search
                </button>
              </form>
            </div>
            {reviewChips.length > 0 && (
              <div className="applied-filters" aria-label="Applied filters">
                {reviewChips.map(({ key, label }) => <button type="button" className="btn-quiet" key={key}
                  aria-label={`Remove filter: ${label}`} onClick={() => clearAppliedReviewFilter(key)}>{label} ×</button>)}
              </div>
            )}
            {reviewDateError ? (
              <p className="err date-range-error" role="alert">{reviewDateError}</p>
            ) : (dateFrom !== selectedFrom || dateTo !== selectedTo) && (
              <p className="date-range-error" role="status">Click Search to apply the date range.</p>
            )}
            <div className="keyword-filter-row">
              <div className="keyword-filter-heading">
                <h3 className="keyword-filter-title">Keyword Search</h3>
                <span className="info-tip">
                  <button
                    type="button"
                    className="info-tip-btn"
                    aria-label="About keyword search"
                  >
                    i
                  </button>
                  <span className="info-tip-bubble" role="tooltip">
                    By default, keyword search checks every item matching the applied filters
                    above (case-insensitive match on topic, idea, snippet,
                    and title). Tick “Search all candidates in the database” to run the
                    same keyword search over every extracted candidate in the database.
                    For AI search over full newsletters, use the AI search tab.
                  </span>
                </span>
              </div>
              <form
                className="keyword-filter-controls"
                aria-label="Keyword search"
                onSubmit={(event) => {
                  event.preventDefault();
                  void applyKeywordSearch();
                }}
              >
                <label className="keyword-scope">
                  <input
                    type="checkbox"
                    checked={searchAllDb}
                    onChange={(e) => setSearchAllDb(e.target.checked)}
                  />
                  Search all candidates in the database
                </label>
                <input
                  type="search"
                  aria-label="Keyword"
                  placeholder="Filter by topic, idea, snippet, or title…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <button
                  type="submit"
                  className="btn-primary"
                  aria-label="Search keywords"
                  disabled={keywordPending || (!search.trim() && !keywordActive)}
                >
                  {keywordPending ? "Searching…" : "Search"}
                </button>
                {keywordActive && (
                  <button
                    type="button"
                    className="btn-quiet"
                    onClick={resetReviewFilters}
                  >
                    Done with search
                  </button>
                )}
              </form>
              {keywordError && <p className="err" role="alert">{keywordError}</p>}
              {searchingAllDb && (
                <p className="keyword-filter-banner">
                  <span>Showing {visible.length} match{visible.length === 1 ? "" : "es"} across the database.</span>
                  {" Use Search next to the dates to return to the review filters."}
                </p>
              )}
            </div>
            <div className="filter-bar">
              <label className="sort-control">
                Sort by
                <select aria-label="Sort extracted items" value={reviewSort} onChange={(event) => {
                  setReviewSort(event.target.value);
                  setCandidateLimit(candidatePageSize);
                }}>
                  <option value="newest">Newsletter date: newest first</option>
                  <option value="oldest">Newsletter date: oldest first</option>
                  <option value="priority">Priority</option>
                </select>
              </label>
              {!waitingForCandidates && !keywordPending && (
                <span className="filter-count" role="status">
                  Showing {mainCards.length} of {visible.length} {showUnprocessed ? "unprocessed items" : "items"}
                </span>
              )}
            </div>
          </>
        )}
      </div>

      <div className="app-scroll">
      {view === "admin" && canAdmin ? (
        <AdminView
          categories={categories}
          setCategories={setCategories}
          processingAvailable={!firebaseMode || settings?.openai_configured === true}
          setError={setError}
          error={error}
        />
      ) : view === "search" ? (
        <SearchView
          candidates={candidates}
          newsletterBounds={newsletterBounds}
          datesLoaded={stats !== null}
          processingAvailable={!firebaseMode || settings?.openai_configured === true}
          keepAvailable={!firebaseMode || settings?.worker_available === true}
          onOpenEmail={openEmail}
          setError={setError}
          error={error}
          categories={categories}
          onAddCategory={addCategory}
          canEdit={canEdit}
          canAdmin={canAdmin}
          onSignIn={() => setSignInOpen(true)}
          onKept={(cand) => {
            setCandidates((prev) => {
              if (prev.some((c) => c.id === cand.id)) {
                return prev.map((c) => (c.id === cand.id ? cand : c));
              }
              return [cand, ...prev];
            });
            api.stats().then(setStats).catch(() => undefined);
          }}
        />
      ) : view === "marked" ? (
        <MarkedView
          candidates={scopedCandidates}
          totalMarked={summaryCounts.marked}
          uncategorisedOnly={candidateScope === "uncategorised-marked"}
          onUncategorisedOnly={(selected) => {
            setCandidateLimit(candidatePageSize);
            setUncategorisedOnly(selected);
          }}
          categoryRevision={categoryRevision}
          categories={categories}
          error={error || candidateError}
          loading={waitingForCandidates && !candidateError}
          onPatch={patch}
          onAddCategory={addCategory}
          onOpenEmail={openEmail}
          openMenu={openMenu}
          setOpenMenu={setOpenMenu}
          canEdit={canEdit}
          canAdmin={canAdmin}
        />
      ) : (
        <>
          <p className="section-label">
            {searchingAllDb ? "Keyword search results" : "Unprocessed queue"}
          </p>
          <main id="candidate-list">
            {waitingForCandidates ? (
              <p className={candidateError ? "err" : "empty-queue"} role={candidateError ? "alert" : "status"}>
                {candidateError ? `Could not load candidates. ${candidateError}` : "Loading candidates…"}
              </p>
            ) : mainCards.length === 0 ? (
              <div className="empty-queue">
                <p>{keywordActive && searchingAllDb
                  ? "No candidates in the database match that keyword."
                  : showUnprocessed && defaultFilters
                  ? "No unprocessed candidates."
                  : "No candidates match the applied filters."}</p>
                {reviewChips.length > 0 && <button type="button" className="btn-quiet" onClick={resetReviewFilters}>Clear filters</button>}
              </div>
            ) : (
              mainCards.map((c) => (
                <CandidateCard
                  key={c.id}
                  c={c}
                  categories={categories}
                  onPatch={patch}
                  onAddCategory={addCategory}
                  onOpenEmail={openEmail}
                  onComment={(candidate, prompt) => setCommentFor({ candidate, prompt })}
                  onRequestDelete={setPendingDelete}
                  canEdit={canEdit}
                  canAdmin={canAdmin}
                />
            ))
          )}
          </main>
        </>
      )}

      {view === "review" && !waitingForCandidates && visible.length > mainCards.length && (
        <div className="comment-form-actions">
          <button type="button" className="btn-quiet" onClick={() => setCandidateLimit((size) => size + candidatePageSize)}>
            Load more candidates
          </button>
        </div>
      )}

      {commentCandidate && canEdit && (
        <CommentPrompt
          c={commentCandidate}
          categories={categories}
          onPatch={patch}
          onAddCategory={addCategory}
          canAdmin={canAdmin}
          prompt={commentFor?.prompt ?? "important"}
          onSave={async (text) => {
            // Keep the editor open on failure so the comment is not lost.
            if (text === commentCandidate.notes) setCommentFor(null);
            else if (await patch(commentCandidate.id, { notes: text })) setCommentFor(null);
          }}
          onClose={() => setCommentFor(null)}
        />
      )}

      {pendingDelete && canEdit && (
        <ConfirmDialog
          title="Delete this item?"
          body={`“${pendingDelete.topic}” will be removed. This cannot be undone.`}
          confirmLabel="Delete"
          onCancel={() => setPendingDelete(null)}
          onConfirm={async () => {
            if (await patch(pendingDelete.id, { deleted: true })) setPendingDelete(null);
          }}
        />
      )}

      {signInOpen && (
        <SignInModal
          authMeta={authMeta}
          onUnlock={handleUnlock}
          onClose={() => setSignInOpen(false)}
        />
      )}

      {(email || emailLoading) && (
        <>
          <div className="email-backdrop" onClick={closeEmail} />
          <div className="email-modal" role="dialog" aria-modal="true" aria-label="Newsletter">
            <div className="email-modal-bar">
              <button
                type="button"
                className="modal-close"
                ref={emailCloseButton}
                onClick={closeEmail}
              >
                Close
              </button>
            </div>
            {emailLoading && !email ? (
              <p className="meta">Loading email…</p>
            ) : email ? (
              <MarkdownBody text={email.body_md} highlight={emailExcerpt} />
            ) : null}
          </div>
        </>
      )}
      </div>
        </>
      )}
    </div>
  );
}

function JobPanel({
  settings,
  job,
  busy,
  error,
  now,
  canEdit,
  onSignIn,
  onSync,
  onDismiss,
}: {
  settings: SettingsStatus | null;
  job: Job | null;
  busy: boolean;
  error: string;
  now: number;
  canEdit: boolean;
  onSignIn: () => void;
  onSync: () => void;
  onDismiss: () => void;
}) {
  const lastSyncIso = settings?.last_successful_sync;
  const lastSync = lastSyncIso ? new Date(lastSyncIso) : null;
  return (
    <section className="job-panel">
      <div className="job-row">
        {canEdit ? (
          <button type="button" className="btn-primary" disabled={busy || (firebaseMode && !settings?.inbox_configured)} onClick={onSync}>
            Sync inbox now
          </button>
        ) : (
          <button type="button" className="btn-primary" onClick={onSignIn}>
            Sign in to sync
          </button>
        )}
        {firebaseMode && settings && (
          <span className="sync-receipt">
            {lastSync && Number.isFinite(lastSync.valueOf()) ? (
              <>
                Last successful sync <time dateTime={lastSyncIso}>{lastSync.toLocaleString("en-PK", {
                  timeZone: "UTC", dateStyle: "medium", timeStyle: "short",
                })} UTC</time>
              </>
            ) : "No successful inbox sync recorded yet."}
          </span>
        )}
      </div>
      {!job && (
        <p className="job-idle">
          {!settings
            ? "Checking the dedicated inbox…"
            : firebaseMode && !settings.inbox_configured
              ? "Inbox sync is unavailable until the worker is connected."
              : !settings.inbox_configured
              ? "Set IMAP_USER, IMAP_PASSWORD, and IMAP_ALLOWED_FROM in .env and restart, so newsletters forwarded to the dedicated inbox can be pulled in."
              : canEdit
                ? `Forward newsletters to ${settings.inbox_email || "the dedicated inbox"} and they are pulled in ${
                    settings.inbox_enabled
                      ? `automatically every day at ${syncHourLabel(settings.sync_hour, settings.sync_timezone)}`
                      : "on request (the daily pull is switched off)"
                  }. Sync inbox now queues a pull. Once it starts, GPT reads each new newsletter and extracts probe ideas (about 2–3 minutes per email).`
                : `Newsletters are pulled into ${settings.inbox_email || "the dedicated inbox"} automatically. You are viewing results — sign in as analyst to sync or mark items.`}
        </p>
      )}
      {error && <p className="err">{error}</p>}
      {job && <JobProgress job={job} now={now} onDismiss={onDismiss} />}
    </section>
  );
}

function JobProgress({ job, now, onDismiss }: { job: Job; now: number; onDismiss: () => void }) {
  const p = job.progress || {};
  const phase = str(p, "phase") || job.status;
  const listed = num(p, "listed");
  const current = num(p, "current");
  const total = num(p, "total");
  const newEmails = num(p, "new_emails");
  const skipped = num(p, "skipped");
  const extracted = num(p, "extracted") || num(p, "extract_extracted");
  const failed = num(p, "failed") || num(p, "extract_failed");
  const empty = num(p, "empty") || num(p, "extract_empty");
  const ideasThisEmail = num(p, "ideas_this_email");
  const alreadyExtracted = num(p, "already_extracted") || num(p, "skipped_extracted");
  const extractSkipped = num(p, "extract_skipped");
  const subject = str(p, "subject");
  const running = job.status === "queued" || job.status === "running";
  const isSync = job.kind === "sync";
  const downloading =
    phase === "connecting" ||
    phase === "listing" ||
    phase === "fetching" ||
    phase === "fetched";
  const extracting = phase === "extracting";

  let title = "Working…";
  let detail = "";
  let hint = "";
  let pct = 0;
  let determinate = false;

  if (job.status === "failed") {
    title = job.kind === "extract" ? "Extraction failed" : "Sync failed";
    detail = job.error || "Something went wrong.";
  } else if (job.status === "queued") {
    title = isSync ? "Inbox sync queued" : "Extraction queued";
    detail = isSync
      ? "Waiting for the worker to check the inbox."
      : "Waiting for the worker to start extraction.";
    if (isSync && job.dispatch_status === "accepted") {
      detail = "GitHub accepted the request. Waiting for the worker to start.";
    } else if (isSync && job.dispatch_status === "fallback") {
      detail = "Immediate startup could not be confirmed. The request is still queued for the scheduled worker.";
    }
    if (firebaseMode && now - Date.parse(job.created_at) >= 120_000) {
      hint = "The worker is taking longer to start. Your request is still queued.";
    }
  } else if (phase === "connecting") {
    title = isSync ? "Step 1 of 2: Connecting to the inbox" : "Connecting to the inbox";
    detail = "Signing in to the dedicated mailbox.";
    hint = "The pull is usually quick. The slow part is next: GPT reads each new newsletter and extracts probe ideas.";
  } else if (phase === "listing") {
    title = isSync ? "Step 1 of 2: Finding emails in inbox" : "Finding emails in inbox";
    detail = "Listing messages from the allowed sender addresses.";
    hint = "The pull is usually quick. The slow part is next: GPT reads each new newsletter and extracts probe ideas.";
  } else if (phase === "fetching") {
    title = listed
      ? `Step 1 of 2: Downloading ${current} of ${listed} from inbox`
      : "Step 1 of 2: Downloading from inbox";
    detail = `${newEmails} new, ${skipped} already stored.`;
    hint = "After the pull, GPT extracts new or pending emails only. Already extracted newsletters are skipped.";
    determinate = listed > 0;
    pct = listed ? Math.min(100, (current / listed) * 100) : 0;
  } else if (phase === "fetched") {
    title = "Step 1 of 2: Inbox pull complete";
    detail = `${listed} message${listed === 1 ? "" : "s"} from the allowed senders. ${newEmails} new, ${skipped} already stored.`;
    hint =
      newEmails > 0
        ? `Starting idea extraction for ${newEmails} new email${newEmails === 1 ? "" : "s"}.`
        : "No new emails to process.";
    determinate = true;
    pct = 100;
  } else if (phase === "extracting") {
    const n = current || 0;
    const of = total || newEmails || 0;
    title = isSync
      ? of
        ? `Step 2 of 2: Extracting probe ideas — ${n} of ${of}`
        : "Step 2 of 2: Extracting probe ideas"
      : of
        ? `Extracting probe ideas — ${n} of ${of}`
        : "Extracting probe ideas";
    detail = subject
      ? `GPT-5.4 is reading “${truncate(subject, 90)}” and pulling out probe ideas.`
      : "GPT-5.4 is reading each newsletter and pulling out probe ideas.";
    const eta = remainingEstimate(n, of);
    hint = [
      "This is the slow part — about 2–3 minutes per email with high reasoning.",
      eta,
      extracted ? `${extracted} newsletter${extracted === 1 ? "" : "s"} already yielded ideas.` : "",
      ideasThisEmail ? `Last email: ${ideasThisEmail} idea${ideasThisEmail === 1 ? "" : "s"}.` : "",
      "You can keep reviewing while this runs.",
    ]
      .filter(Boolean)
      .join(" ");
    determinate = of > 0;
    pct = of ? Math.min(100, (Math.max(n - 0.15, 0) / of) * 100) : 0;
  } else if (job.status === "done") {
    title = job.kind === "extract" ? "Extraction complete" : "Sync complete";
    const skippedExtracted = alreadyExtracted || (extracted === 0 ? extractSkipped : 0);
    if (isSync && newEmails === 0 && extracted === 0 && skippedExtracted > 0) {
      title = "Already extracted";
      detail = `Nothing new in the inbox. ${skippedExtracted} newsletter${skippedExtracted === 1 ? " was" : "s were"} already processed — GPT was not re-run.`;
    } else {
      const parts = [];
      if (isSync) {
        parts.push(newEmails
          ? `Pulled ${newEmails} new email${newEmails === 1 ? "" : "s"}`
          : listed ? "No new eligible emails were added" : "No new emails found");
        if (skipped) parts.push(`${skipped} already stored`);
        const rejected = num(p, "rejected_from");
        if (rejected) parts.push(`${rejected} skipped by sender filter`);
      }
      if (extracted) {
        parts.push(`Extracted ideas from ${extracted} email${extracted === 1 ? "" : "s"}`);
      } else {
        parts.push("No new ideas extracted");
      }
      if (skippedExtracted) {
        parts.push(`skipped ${skippedExtracted} already extracted`);
      }
      if (empty) parts.push(`${empty} with no probes`);
      if (failed) parts.push(`${failed} failed`);
      detail = parts.join(". ") + ".";
    }
    determinate = true;
    pct = 100;
  }

  const downloadState = !isSync
    ? "hidden"
    : job.status === "done" || extracting
      ? "done"
      : downloading
        ? "active"
        : "pending";
  const extractState =
    job.status === "done"
      ? "done"
      : extracting || job.kind === "extract"
        ? "active"
        : "pending";

  return (
    <div className={`job-progress ${job.status}`}>
      {running && (
        <ol className="job-steps" aria-label="Sync stages">
          {downloadState !== "hidden" && (
            <li className={downloadState}>
              <span className="step-n">1</span>
              Pull from inbox
            </li>
          )}
          <li className={extractState}>
            <span className="step-n">{downloadState === "hidden" ? "1" : "2"}</span>
            Extract probe ideas
          </li>
        </ol>
      )}
      <h2>{title}</h2>
      <p className="detail">
        {detail}
        {running ? ` · ${elapsed(job.created_at, now)} elapsed` : ""}
      </p>
      {running && hint && <p className="job-hint">{hint}</p>}
      {running && (
        <div className="progress-track" aria-hidden="true">
          <div
            className={`progress-fill ${determinate ? "" : "indeterminate"}`}
            style={determinate ? { width: `${pct}%` } : undefined}
          />
        </div>
      )}
      {!running && (
        <button type="button" className="btn-quiet" onClick={onDismiss}>
          Dismiss
        </button>
      )}
    </div>
  );
}

type CandidateMark = "important" | "shortlisted";

function CandidateMarkActions({
  c, categories, onPatch, onComment, importantOffLabel,
}: {
  c: Candidate;
  categories: Category[];
  onPatch: (id: number, body: Record<string, unknown>, onSaved?: (candidate: Candidate) => void) => Promise<boolean>;
  onComment?: (candidate: Candidate, prompt: "important" | "probe") => void;
  importantOffLabel: string;
}) {
  const [pendingMark, setPendingMark] = useState<CandidateMark | null>(null);
  const [category, setCategory] = useState("");
  const [busy, setBusy] = useState(false);

  async function saveMark(field: CandidateMark, turningOn: boolean, categoryFields = {}) {
    setBusy(true);
    try {
      const saved = await onPatch(c.id, { [field]: turningOn, ...categoryFields },
        turningOn && onComment
          ? (candidate) => onComment(candidate, field === "shortlisted" ? "probe" : "important")
          : undefined);
      if (saved) setPendingMark(null);
    } finally {
      setBusy(false);
    }
  }

  function toggleMark(field: CandidateMark) {
    if (!c[field] && !categories.some((option) => option.id === c.category_id)) {
      setCategory("");
      setPendingMark(field);
    } else {
      void saveMark(field, !c[field]);
    }
  }

  return (
    <>
      <button type="button" className={`btn-important ${c.important ? "is-on" : ""}`}
        disabled={busy || pendingMark !== null} onClick={() => toggleMark("important")}>
        {c.important ? importantOffLabel : "Mark Important"}
      </button>
      <button type="button" className={`btn-shortlist ${c.shortlisted ? "is-on" : ""}`}
        disabled={busy || pendingMark !== null} onClick={() => toggleMark("shortlisted")}>
        {c.shortlisted ? "Remove from Shortlist" : "Shortlist for Probe"}
      </button>
      {pendingMark && (
        <form className="mark-category-form" aria-label="Choose a category before marking"
          onSubmit={(event) => {
            event.preventDefault();
            if (!category || busy) return;
            void saveMark(pendingMark, true, category === UNCATEGORISED
              ? { clear_category: true }
              : { category_id: Number(category) });
          }}>
          <label>
            Category for this mark{" "}
            <select value={category} disabled={busy} onChange={(event) => setCategory(event.target.value)}>
              <option value="">Choose a category…</option>
              {categories.filter((option) => !option.deprecated).map(({ id, name }) => (
                <option key={id} value={id}>{name}</option>
              ))}
              <option value={UNCATEGORISED}>Uncategorised (for Admin review)</option>
            </select>
          </label>
          <button type="submit" disabled={!category || busy}>Save mark</button>
          <button type="button" disabled={busy} onClick={() => setPendingMark(null)}>Cancel</button>
        </form>
      )}
    </>
  );
}

function CandidateCard({
  c,
  categories,
  onPatch,
  onAddCategory,
  onOpenEmail,
  onComment,
  onRequestDelete,
  canEdit = true,
  canAdmin = false,
}: {
  c: Candidate;
  categories: Category[];
  onPatch: (id: number, body: Record<string, unknown>, onSaved?: (candidate: Candidate) => void) => Promise<boolean>;
  onAddCategory: (name: string) => Promise<Category>;
  onOpenEmail: (id: number, excerpt: string) => void;
  onComment: (candidate: Candidate, prompt: "important" | "probe") => void;
  onRequestDelete: (c: Candidate) => void;
  canEdit?: boolean;
  canAdmin?: boolean;
}) {
  const cls = [
    "candidate-card",
    c.important ? "is-important" : "",
    c.shortlisted ? "is-shortlisted" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <article className={cls}>
      <div className="card-top">
        <div>
          <span className={`badge ${c.tag_slug}`}>{c.tag}</span>
          {c.important && <span className="badge important-flag">Marked important by user</span>}
          {c.shortlisted && <span className="badge shortlist-flag">Shortlisted by user</span>}
        </div>
        <div className="card-actions">
          <CategoryPicker
            c={c}
            categories={categories}
            onPatch={onPatch}
            onAddCategory={onAddCategory}
            canEdit={canEdit}
            canAdmin={canAdmin}
          />
          {canEdit ? (
            <>
              <CandidateMarkActions c={c} categories={categories} onPatch={onPatch}
                onComment={onComment} importantOffLabel="Unmark Important" />
              <button
                type="button"
                className="btn-delete"
                onClick={() => onRequestDelete(c)}
              >
                Delete
              </button>
            </>
          ) : null}
        </div>
      </div>
      <h2>{c.topic}</h2>
      <p className="meta">
        {c.email_date || c.date_iso} ·{" "}
        <button type="button" className="linkish" onClick={() => onOpenEmail(c.email_id, c.excerpt)}>
          {c.email_title}
        </button>
      </p>
      <div className="field-block">
        <p className="field-label">AI News snippet:</p>
        <blockquote className="excerpt">
          <MarkdownInline text={c.excerpt} />
        </blockquote>
      </div>
      <div className="field-block">
        <p className="field-label">Analyzer agent comment:</p>
        <p className="idea">{c.main_idea}</p>
      </div>
      <CommentDisplay
        c={c}
        onEdit={() => onComment(c, c.shortlisted ? "probe" : "important")}
        canEdit={canEdit}
      />
    </article>
  );
}

function MarkedRow({
  c,
  categories,
  onPatch,
  onAddCategory,
  onOpenEmail,
  canEdit = true,
  canAdmin = false,
}: {
  c: Candidate;
  categories: Category[];
  onPatch: (id: number, body: Record<string, unknown>) => Promise<boolean>;
  onAddCategory: (name: string) => Promise<Category>;
  onOpenEmail: (id: number, excerpt: string) => void;
  canEdit?: boolean;
  canAdmin?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const added = formatMarkedDate(c.marked_at);
  return (
    <article className="marked-row">
      <div className="card-top">
        <div>
          {c.important && <span className="badge important-flag">Important</span>}
          {c.shortlisted && <span className="badge shortlist-flag">Shortlisted</span>}
          <span className="badge cat-flag">{c.category_name || "Uncategorised"}</span>
        </div>
        <span className="marked-date">Date marked: {added || "Not recorded"}</span>
      </div>
      <h2>{c.topic}</h2>
      <p className="meta">
        Newsletter date: {c.date_iso || c.email_date || "Not recorded"} ·{" "}
        <button type="button" className="linkish" onClick={() => onOpenEmail(c.email_id, c.excerpt)}>
          {c.email_title}
        </button>
      </p>
      <div className="field-block">
        <p className="field-label">AI News snippet:</p>
        <blockquote className="excerpt">
          <MarkdownInline text={c.excerpt} />
        </blockquote>
      </div>
      <div className="field-block">
        <p className="field-label">Analyzer agent comment:</p>
        <p className="idea">{c.main_idea}</p>
      </div>
      {editing && canEdit ? (
        <CommentBox
          value={c.notes}
          placeholder={
            c.shortlisted
              ? "Why is this worth a probe? (optional)"
              : "Why is this important? (optional)"
          }
          onSave={async (text) => {
            if (text === c.notes) setEditing(false);
            else if (await onPatch(c.id, { notes: text })) setEditing(false);
          }}
          onCancel={() => setEditing(false)}
        />
      ) : (
        <CommentDisplay c={c} onEdit={() => setEditing(true)} canEdit={canEdit} />
      )}
      {canEdit && (
        <div className="marked-actions">
          <CategoryPicker
            c={c}
            categories={categories}
            onPatch={onPatch}
            onAddCategory={onAddCategory}
            canAdmin={canAdmin}
          />
          <CandidateMarkActions c={c} categories={categories} onPatch={onPatch}
            importantOffLabel="Mark not important" />
        </div>
      )}
    </article>
  );
}

const MARK_VIEWS: { id: MarkView; label: string }[] = [
  { id: "all", label: "All marked" },
  { id: "important", label: "Important only" },
  { id: "shortlist", label: "Shortlisted only" },
];

function MarkedView({
  candidates,
  totalMarked: overallMarked,
  uncategorisedOnly,
  onUncategorisedOnly,
  categoryRevision,
  categories,
  error,
  loading,
  onPatch,
  onAddCategory,
  onOpenEmail,
  openMenu,
  setOpenMenu,
  canEdit = true,
  canAdmin = false,
}: {
  candidates: Candidate[];
  totalMarked: number | null;
  uncategorisedOnly: boolean;
  onUncategorisedOnly: (selected: boolean) => void;
  categoryRevision: number;
  categories: Category[];
  error: string;
  loading: boolean;
  onPatch: (id: number, body: Record<string, unknown>) => Promise<boolean>;
  onAddCategory: (name: string) => Promise<Category>;
  onOpenEmail: (id: number, excerpt: string) => void;
  openMenu: string | null;
  setOpenMenu: (id: string | null) => void;
  canEdit?: boolean;
  canAdmin?: boolean;
}) {
  const [savedMarked] = useState(() => readFilterPreferences("marked"));
  const [appliedFilters, setAppliedFilters] = useState<{ view: MarkView; hiddenCats: Set<string> }>(
    () => ({
      view: MARK_VIEWS.find(({ id }) => id === savedMarked.view)?.id ?? "all",
      hiddenCats: new Set(savedStrings(savedMarked.hiddenCats)),
    }),
  );
  const [appliedSearch, setAppliedSearch] = useState(() => savedText(savedMarked.keyword));
  const [view, setView] = useState(appliedFilters.view);
  const [hiddenCats, setHiddenCats] = useState(appliedFilters.hiddenCats);
  const [search, setSearch] = useState(appliedSearch);

  useEffect(() => {
    saveFilterPreferences("marked", {
      view: appliedFilters.view,
      hiddenCats: [...appliedFilters.hiddenCats],
      keyword: appliedSearch,
    });
  }, [appliedFilters, appliedSearch]);
  const [markedSort, setMarkedSort] = useSortPreference("marked");
  const [pageSize, setPageSize] = useState(candidatePageSize);

  const rows = useMemo(
    () => filterMarkedCandidates(
      uncategorisedOnly ? candidates.filter((candidate) => candidate.category_id == null) : candidates,
      {
        ...appliedFilters,
        search: appliedSearch,
        by: markedSort.startsWith("newsletter") ? "newsletter" : "marked",
        order: markedSort.endsWith("oldest") ? "oldest" : "newest",
      },
    ),
    [candidates, appliedFilters, appliedSearch, uncategorisedOnly, markedSort],
  );
  const shownRows = rows.slice(0, pageSize);
  const hasMore = shownRows.length < rows.length;
  const marked = useMemo(() => candidates.filter((candidate) => !candidate.deleted && isMarked(candidate)), [candidates]);
  const [categorySummary, setCategorySummary] = useState<Awaited<ReturnType<typeof readMarkedCategoryCounts>>>();
  const [categoryCountError, setCategoryCountError] = useState("");
  const categoryMenuOpen = openMenu === "marked-categories";
  useEffect(() => {
    if (!firebaseMode || !categoryMenuOpen) return;
    let active = true;
    setCategorySummary(undefined);
    setCategoryCountError("");
    readMarkedCategoryCounts(categories).then(
      (summary) => { if (active) setCategorySummary(summary); },
      (error: Error) => { if (active) setCategoryCountError(error.message); },
    );
    return () => { active = false; };
  }, [categories, categoryMenuOpen, categoryRevision, overallMarked]);
  const loadedCategoryCounts = useMemo(() => countByCategory(marked), [marked]);
  const categoryCounts = firebaseMode ? categorySummary?.counts : loadedCategoryCounts;
  const totalMarked = (categoryMenuOpen ? categorySummary?.total : undefined) ?? overallMarked;
  const allMarked = !uncategorisedOnly && appliedFilters.view === "all" && allCategoriesOn(appliedFilters.hiddenCats, categories) && !appliedSearch;

  function clearFilters() {
    setPageSize(candidatePageSize);
    setView("all");
    setHiddenCats(showAllCategories());
    setSearch("");
    setAppliedFilters({ view: "all", hiddenCats: showAllCategories() });
    setAppliedSearch("");
    setOpenMenu(null);
  }

  return (
    <>
      {error && <p className="err marked-error">{error}</p>}
      <div className="overview-strip">
        <span className="overview-stat">Total marked: <strong>{totalMarked ?? "—"}</strong></span>
        <span className="overview-range">Important or shortlisted for a probe. Items with both marks count once.</span>
      </div>
      <div className="marked-toolbar">
      <div className="filter-bar">
        <div className="segmented">
          {MARK_VIEWS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={view === opt.id ? "on" : ""}
              aria-pressed={view === opt.id}
              onClick={() => setView(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <CategoryFilterMenu
          id="marked-categories"
          categories={categories}
          counts={categoryCounts}
          hidden={hiddenCats}
          setHidden={setHiddenCats}
          openId={openMenu}
          setOpenId={setOpenMenu}
          onAddCategory={canAdmin ? onAddCategory : undefined}
        />
        {firebaseMode && categoryMenuOpen && !categoryCounts && (
          <span className="filter-count" role="status">
            {categoryCountError || "Loading category totals…"}
          </span>
        )}
        <button
          type="button"
          className="btn-quiet"
          onClick={() => {
            clearFilters();
            if (uncategorisedOnly) onUncategorisedOnly(false);
          }}
        >
          Clear filters
        </button>
        {firebaseMode && canAdmin && (
          <button type="button" className="btn-quiet" aria-pressed={uncategorisedOnly}
            onClick={() => {
              clearFilters();
              onUncategorisedOnly(!uncategorisedOnly);
            }}>
            Review Uncategorised
          </button>
        )}
        <button
          type="button"
          className="btn-primary"
          aria-label="Search with marked-item filters"
          onClick={() => {
            setPageSize(candidatePageSize);
            setAppliedFilters({ view, hiddenCats });
            setOpenMenu(null);
          }}
        >
          Search
        </button>
      </div>
      <div className="keyword-filter-row">
        <h3 className="keyword-filter-title">Keyword Search</h3>
        <form
          className="keyword-filter-controls"
          aria-label="Marked-item keyword search"
          onSubmit={(event) => {
            event.preventDefault();
            setPageSize(candidatePageSize);
            setAppliedSearch(search.trim());
          }}
        >
          <input
            type="search"
            aria-label="Marked-item keyword"
            placeholder="Filter by topic, idea, comment, or title…"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <button
            type="submit"
            className="btn-primary"
            aria-label="Search marked-item keywords"
            disabled={!search.trim() && !appliedSearch}
          >
            Search
          </button>
        </form>
      </div>
      <div className="filter-bar">
        <label className="sort-control">
          Sort by
          <select aria-label="Sort marked items" value={markedSort} onChange={(event) => {
            setMarkedSort(event.target.value);
            setPageSize(candidatePageSize);
          }}>
            <option value="marked-newest">Date marked: newest first</option>
            <option value="marked-oldest">Date marked: oldest first</option>
            <option value="newsletter-newest">Newsletter date: newest first</option>
            <option value="newsletter-oldest">Newsletter date: oldest first</option>
          </select>
        </label>
        {!loading && (
          <span className="filter-count" role="status">
            Showing {shownRows.length} of {allMarked ? totalMarked ?? rows.length : rows.length} {allMarked ? "marked items" : "matching marked items"}
          </span>
        )}
      </div>
      </div>

      <main id="marked-list">
        {loading ? (
          <p className="empty-queue" role="status">Loading marked items…</p>
        ) : error && rows.length === 0 ? null : rows.length === 0 ? (
          <div className="empty-queue">
            {uncategorisedOnly && candidates.every((candidate) => candidate.category_id != null)
              ? "No uncategorised marked items to review."
              : marked.length === 0
              ? "Nothing marked yet. Mark an item important or shortlist it in Review and it shows up here."
              : "No marked items match these filters."}
          </div>
        ) : (
          shownRows.map((c) => (
            <MarkedRow
              key={c.id}
              c={c}
              categories={categories}
              onPatch={onPatch}
              onAddCategory={onAddCategory}
              onOpenEmail={onOpenEmail}
              canEdit={canEdit}
              canAdmin={canAdmin}
            />
          ))
        )}
      </main>
      {!loading && hasMore && (
        <div className="comment-form-actions">
          <button type="button" className="btn-quiet" onClick={() => setPageSize((size) => size + candidatePageSize)}>
            Load more marked items
          </button>
        </div>
      )}
    </>
  );
}

const HIT_VIEWS: { id: HitView; label: string }[] = [
  { id: "all", label: "All findings" },
  { id: "direct", label: "Direct answers" },
  { id: "related", label: "Related" },
];

const EXAMPLE_QUESTION =
  "List the studies and papers mentioned in the emails that conclude the harness affects how well models perform on benchmark tasks.";

/**
 * Agentic search over the stored emails: the backend reads the range in batches
 * and streams findings back, so results appear while the search is still going.
 */
function SearchView({
  newsletterBounds,
  datesLoaded,
  processingAvailable,
  keepAvailable,
  onOpenEmail,
  setError,
  error,
  categories,
  candidates,
  onAddCategory,
  onKept,
  canEdit = true,
  canAdmin = false,
  onSignIn,
}: {
  newsletterBounds: NewsletterBounds | null;
  datesLoaded: boolean;
  processingAvailable: boolean;
  keepAvailable: boolean;
  onOpenEmail: (id: number, excerpt: string) => void;
  setError: (s: string) => void;
  error: string;
  categories: Category[];
  candidates: Candidate[];
  onAddCategory: (name: string) => Promise<Category>;
  onKept: (c: Candidate) => void;
  canEdit?: boolean;
  canAdmin?: boolean;
  onSignIn?: () => void;
}) {
  const [question, setQuestion] = useState("");
  const [savedSearch] = useState(() => readFilterPreferences("search"));
  const [chosenDates, setChosenDates] = useState(() => {
    const from = savedDate(savedSearch.from);
    const to = savedDate(savedSearch.to);
    return (from || to) && !dateRangeError(from, to, null) ? { from, to } : null;
  });
  const defaultRange = newsletterBounds ? defaultAiSearchRange(newsletterBounds) : null;
  const from = (chosenDates ?? defaultRange)?.from ?? "";
  const to = (chosenDates ?? defaultRange)?.to ?? "";
  const [history, setHistory] = useState<IdeaSearch[]>([]);
  const [active, setActive] = useState<IdeaSearchDetail | null>(null);
  const [preview, setPreview] = useState<SearchPreview | null>(null);
  const [starting, setStarting] = useState(false);
  const [hitView, setHitView] = useState<HitView>(() =>
    HIT_VIEWS.find(({ id }) => id === savedSearch.hitView)?.id ?? "all",
  );
  const [hitSearch, setHitSearch] = useState(() => savedText(savedSearch.keyword));
  const [hitSort, setHitSort] = useSortPreference("search");
  const [hitLimit, setHitLimit] = useState(candidatePageSize);
  const [hiddenHitCategories, setHiddenHitCategories] = useState(() => new Set(savedStrings(savedSearch.hiddenCats)));
  const [hitMenu, setHitMenu] = useState<string | null>(null);
  const [linkedCategories, setLinkedCategories] = useState<Map<number, number | null>>(() => new Map());
  const [keepHit, setKeepHit] = useState<SearchHit | null>(null);
  const [now, setNow] = useState(Date.now());

  const running = isSearchRunning(active);
  const searchDateError = dateRangeError(from, to, newsletterBounds);
  const missingNewsletters = firebaseMode && !newsletterBounds;
  const canSubmit = processingAvailable && !missingNewsletters && !starting && !running &&
    !!question.trim() && !!from && !!to && !searchDateError;
  const missingDates = processingAvailable && !missingNewsletters && !!question.trim() && (!from || !to);
  const usingDefaultRange =
    !!defaultRange && from === defaultRange.from && to === defaultRange.to;

  useEffect(() => {
    saveFilterPreferences("search", {
      from: chosenDates?.from ?? "",
      to: chosenDates?.to ?? "",
      hitView,
      keyword: hitSearch,
      hiddenCats: [...hiddenHitCategories],
    });
  }, [chosenDates, hitView, hitSearch, hiddenHitCategories]);

  const openSearch = useCallback(
    async (id: number) => {
      try {
        setActive(await api.search(id));
        setHitLimit(candidatePageSize);
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [setError],
  );

  // Reattach to a search still running from an earlier visit or page reload.
  useEffect(() => {
    api
      .searches()
      .then((rows) => {
        setHistory(rows);
        const live = rows.find(isSearchRunning);
        if (live) openSearch(live.id);
      })
      .catch((e: Error) => setError(e.message));
  }, [openSearch, setError]);

  useEffect(() => {
    if ((!from && !to) || dateRangeError(from, to, newsletterBounds)) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    const t = setTimeout(() => {
      api
        .searchPreview({ date_from: from || undefined, date_to: to || undefined })
        .then((p) => {
          if (!cancelled) setPreview(p);
        })
        .catch(() => undefined);
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [from, to, newsletterBounds]);

  useEffect(() => {
    if (!running || !active) return;
    const id = active.id;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    function update(next: IdeaSearchDetail) {
      setActive((current) => current?.id === id ? {
        ...next,
        question: next.question || current.question,
        date_from: next.date_from ?? current.date_from,
        date_to: next.date_to ?? current.date_to,
      } : current);
      if (!isSearchRunning(next)) {
        api.searches().then(setHistory).catch(() => undefined);
      }
    }
    const stop = firebaseMode
      ? watchSearch(id, update, (error) => setError(error.message))
      : (() => {
          const poll = setInterval(() => api.search(id).then(update).catch(() => undefined), 2000);
          return () => clearInterval(poll);
        })();
    return () => {
      clearInterval(tick);
      stop();
    };
  }, [running, active?.id, setError]);

  async function run() {
    if (!canSubmit) return;
    const q = question.trim();
    setStarting(true);
    setError("");
    try {
      const created = await api.createSearch({
        question: q,
        date_from: from || undefined,
        date_to: to || undefined,
      });
      setHistory((prev) => [created, ...prev]);
      setActive({ ...created, hits: [] });
      setHitLimit(candidatePageSize);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setStarting(false);
    }
  }

  async function remove(id: number) {
    try {
      await api.deleteSearch(id);
      setHistory((prev) => prev.filter((s) => s.id !== id));
      if (active?.id === id) setActive(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const pastSearches = useMemo(() => sortSearchesNewestFirst(history), [history]);
  const hits = active?.hits ?? [];
  const candidateCategories = useMemo(() => new Map(candidates.map((candidate) => [
    candidate.id,
    candidate.category_id,
  ])), [candidates]);
  const missingCategoryIds = Array.from(new Set(
    hits.map((hit) => hit.candidate_id).filter((id): id is number => id !== null && !candidateCategories.has(id)),
  )).sort((a, b) => a - b).join(",");

  useEffect(() => {
    if (!firebaseMode || !missingCategoryIds) return;
    let current = true;
    readCandidateCategoryIds(missingCategoryIds.split(","))
      .then((ids) => { if (current) setLinkedCategories(ids); })
      .catch((error: Error) => { if (current) setError(error.message); });
    return () => { current = false; };
  }, [missingCategoryIds, setError]);

  const counts = useMemo(() => countByRelevance(hits), [hits]);
  const shown = useMemo(
    () => filterHits(hits, { view: hitView, search: hitSearch }).filter((hit) => {
      if (!hiddenHitCategories.size) return true;
      if (hit.candidate_id === null) return isCategoryOn(hiddenHitCategories, UNCATEGORISED);
      const categoryId = candidateCategories.has(hit.candidate_id)
        ? candidateCategories.get(hit.candidate_id)
        : linkedCategories.get(hit.candidate_id);
      return categoryId !== undefined && isCategoryOn(hiddenHitCategories, categoryKey(categoryId));
    }).sort((a, b) =>
      (hitSort === "direct" ? Number(b.relevance === "direct") - Number(a.relevance === "direct") : 0) ||
      compareDates(a.date_iso || a.email_date, b.date_iso || b.email_date, hitSort === "oldest" ? "oldest" : "newest") ||
      a.title.localeCompare(b.title) || a.id - b.id,
    ),
    [hits, hitView, hitSearch, hiddenHitCategories, candidateCategories, linkedCategories, hitSort],
  );
  const shownHits = shown.slice(0, hitLimit);
  const progress = active ? searchProgress(active) : null;

  return (
    <>
      <section className="search-panel">
        <h2>AI search over full newsletters</h2>
        <p className="search-intro">
          Ask a question and GPT reads whole newsletters in batches, quoting the passages that
          bear on it. This is AI search over full email text — not the keyword filter on the
          first tab. It defaults to the last two weeks of newsletters already in the
          database, and it does not pull mail from the inbox.
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <textarea
            rows={3}
            value={question}
            placeholder={EXAMPLE_QUESTION}
            aria-label="Your question"
            disabled={starting || running}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) run();
            }}
          />
          <div className="search-controls">
            <label className="date-mini">
              From
              <input
                type="date"
                value={from}
                min={newsletterBounds?.oldest}
                max={
                  newsletterBounds && newsletterBounds.newest < todayISO()
                    ? newsletterBounds.newest
                    : todayISO()
                }
                disabled={starting || running}
                onChange={(e) => setChosenDates({ from: e.target.value, to })}
              />
            </label>
            <label className="date-mini">
              To
              <input
                type="date"
                value={to}
                min={newsletterBounds?.oldest}
                max={
                  newsletterBounds && newsletterBounds.newest < todayISO()
                    ? newsletterBounds.newest
                    : todayISO()
                }
                disabled={starting || running}
                onChange={(e) => setChosenDates({ from, to: e.target.value })}
              />
            </label>
            <button
              type="submit"
              className="btn-primary"
              disabled={!canSubmit}
              aria-describedby="ai-search-status"
            >
              {active?.status === "queued" ? "Queued…" : running ? "Searching…" : "Search emails"}
            </button>
            {!question.trim() && (
              <button
                type="button"
                className="btn-quiet"
                onClick={() => setQuestion(EXAMPLE_QUESTION)}
              >
                Use the example
              </button>
            )}
            {!missingNewsletters && <span className="search-scope">
              {usingDefaultRange
                ? `Default range (${from} to ${to}). `
                : from && to
                  ? `${from} to ${to}. `
                  : "Defaults to the last two weeks. "}
              {preview ? searchScopeLabel(preview) : ""}
            </span>}
          </div>
          <div id="ai-search-status" className="search-scope" role="status">
            {!processingAvailable && <p>AI search is unavailable until the processing worker is connected.</p>}
            {missingNewsletters && datesLoaded && <p>No dated newsletters are available to search yet. Import the previous data or sync the inbox first.</p>}
            {missingNewsletters && !datesLoaded && !error && <p>Checking available newsletter dates…</p>}
            {missingDates && <p>Choose a From and To date to search.</p>}
            {searchDateError && <p className="err date-range-error">{searchDateError}</p>}
          </div>
        </form>
        {(starting || running) && (
          <div className="search-live" role="status" aria-live="polite">
            <p>
              {running && active
                ? searchStatusLine(active)
                : "Submitting AI search…"}
              {running && active ? ` · ${elapsed(active.created_at, now)} elapsed` : ""}
            </p>
            <div className="progress-track">
              <div
                className={`progress-fill ${progress && progress.determinate ? "" : "indeterminate"}`}
                style={
                  progress && progress.determinate ? { width: `${progress.pct}%` } : undefined
                }
              />
            </div>
          </div>
        )}
        {error && <p className="err">{error}</p>}
      </section>

      {pastSearches.length > 0 && (
        <details className="search-history">
          <summary>View my past searches</summary>
          <p className="search-history-hint">
            Select a question to open its saved findings.
          </p>
          <table className="search-history-table">
            <thead>
              <tr>
                <th>Search date</th>
                <th>Question</th>
                <th>Date range</th>
                <th>
                  <span className="sr-only">Delete</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {pastSearches.map((s) => (
                <tr
                  key={s.id}
                  className={active?.id === s.id ? "on" : ""}
                  onClick={() => openSearch(s.id)}
                >
                  <td className="search-history-when">
                    {searchWhenLabel(s.created_at)}
                    {isSearchRunning(s) ? " · running" : ""}
                  </td>
                  <td className="search-history-question" title={s.question}>
                    <button
                      type="button"
                      className="search-history-open"
                      onClick={(event) => {
                        event.stopPropagation();
                        openSearch(s.id);
                      }}
                    >
                      {s.question}
                    </button>
                  </td>
                  <td className="search-history-range">{searchRangeLabel(s)}</td>
                  <td className="search-history-delete">
                    {canEdit ? (
                      <button
                        type="button"
                        className="chip-x"
                        aria-label={isSearchRunning(s) ? "Cancel this search" : "Remove this search from history"}
                        onClick={(e) => {
                          e.stopPropagation();
                          remove(s.id);
                        }}
                      >
                        ×
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      )}

      <section className="search-result-head" aria-label="Finding filters">
        {active && (
          <>
            <h2>{active.question}</h2>
            <p className="meta">
              {searchRangeLabel(active)} · {searchStatusLine(active)}
              {running ? ` · ${elapsed(active.created_at, now)} elapsed` : ""}
            </p>
            {active.status === "done" && (
              <div className="search-completion" aria-label="Search coverage">
                <span>{active.emails_read !== undefined || active.chunks_failed === 0
                  ? `Newsletters read: ${active.emails_read ?? active.emails_total} of ${active.emails_total}`
                  : `Newsletters selected: ${active.emails_total}`}</span>
                <span>{active.source_date_from && active.source_date_to
                  ? `Source dates: ${active.source_date_from} to ${active.source_date_to}`
                  : `Requested dates: ${searchRangeLabel(active)}`}</span>
                <span>{active.chunks_failed} failed {active.chunks_failed === 1 ? "batch" : "batches"}</span>
              </div>
            )}
            {running && progress && (
              <div className="progress-track" aria-hidden="true">
                <div
                  className={`progress-fill ${progress.determinate ? "" : "indeterminate"}`}
                  style={progress.determinate ? { width: `${progress.pct}%` } : undefined}
                />
              </div>
            )}
          </>
        )}
        <div className="filter-bar">
          <CategoryFilterMenu
            id="finding-categories"
            categories={categories}
            hidden={hiddenHitCategories}
            setHidden={(next) => { setHiddenHitCategories(next); setHitLimit(candidatePageSize); }}
            openId={hitMenu}
            setOpenId={setHitMenu}
            onAddCategory={canAdmin ? onAddCategory : undefined}
          />
          {hits.length > 0 && (
            <>
              <div className="segmented">
                {HIT_VIEWS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={hitView === opt.id ? "on" : ""}
                    onClick={() => { setHitView(opt.id); setHitLimit(candidatePageSize); }}
                  >
                    {opt.label}
                    {opt.id === "direct" && counts.direct ? ` · ${counts.direct}` : ""}
                    {opt.id === "related" && counts.related ? ` · ${counts.related}` : ""}
                  </button>
                ))}
              </div>
              <input
                type="search"
                placeholder="Search within findings…"
                value={hitSearch}
                onChange={(e) => { setHitSearch(e.target.value); setHitLimit(candidatePageSize); }}
              />
            </>
          )}
        </div>
        {hits.length > 0 && (
          <div className="filter-bar">
            <label className="sort-control">
              Sort by
              <select aria-label="Sort AI search findings" value={hitSort} onChange={(event) => {
                setHitSort(event.target.value);
                setHitLimit(candidatePageSize);
              }}>
                <option value="newest">Source newsletter date: newest first</option>
                <option value="oldest">Source newsletter date: oldest first</option>
                <option value="direct">Direct answers first</option>
              </select>
            </label>
            <span className="filter-count">Showing {shownHits.length} of {shown.length} findings</span>
          </div>
        )}
      </section>

      <main id="search-results">
        {!active ? (
          <div className="empty-queue">
            Ask a question above. The search reads whole newsletters, so it finds passages that a
            keyword search would miss.
          </div>
        ) : shown.length === 0 ? (
          active.status !== "failed" && active.status !== "cancelled" && (
            <div className="empty-queue">
              {active.status === "queued"
                ? "The worker will pick up this search automatically. A GitHub Actions delay can extend the wait."
                : running
                ? active.chunks_total
                  ? "Reading newsletters. Findings appear here as each batch finishes."
                  : "Preparing the newsletters for the search."
                : hits.length === 0
                  ? "Nothing in these emails answers that question. Try widening the date range or asking it a different way."
                  : "No findings match this filter."}
            </div>
          )
        ) : (
          shownHits.map((h) => (
            <HitCard
              key={h.id}
              h={h}
              onOpenEmail={onOpenEmail}
              canEdit={canEdit}
              keepAvailable={keepAvailable}
              onKeep={() => setKeepHit(h)}
              onSignIn={onSignIn}
            />
          ))
        )}
      </main>
      {shown.length > shownHits.length && (
        <div className="comment-form-actions">
          <button type="button" className="btn-quiet" onClick={() => setHitLimit((size) => size + candidatePageSize)}>
            Load more findings
          </button>
        </div>
      )}

      {keepHit && active && canEdit && (
        <KeepHitPrompt
          hit={keepHit}
          categories={categories}
          onAddCategory={onAddCategory}
          canAdmin={canAdmin}
          onClose={() => setKeepHit(null)}
          onSave={async (body) => {
            const out = await api.keepHit(active.id, keepHit.id, body);
            setActive((prev) =>
              prev
                ? { ...prev, hits: prev.hits.map((h) => (h.id === out.hit.id ? out.hit : h)) }
                : prev,
            );
            onKept(out.candidate);
            setKeepHit(null);
          }}
        />
      )}
    </>
  );
}

function HitCard({
  h,
  onOpenEmail,
  onKeep,
  canEdit = true,
  keepAvailable = true,
  onSignIn,
}: {
  h: SearchHit;
  onOpenEmail: (id: number, excerpt: string) => void;
  onKeep: () => void;
  canEdit?: boolean;
  keepAvailable?: boolean;
  onSignIn?: () => void;
}) {
  return (
    <article className={`hit-card ${h.relevance === "direct" ? "is-direct" : ""}`}>
      <div className="card-top">
        <div>
          <span className={`badge ${h.relevance === "direct" ? "hit-direct" : "hit-related"}`}>
            {relevanceLabel(h.relevance)}
          </span>
          {h.candidate_id ? (
            <span className="badge important-flag">Added to marked items</span>
          ) : null}
        </div>
        {h.candidate_id ? null : canEdit ? (
          <button type="button" className="btn-primary" onClick={onKeep} disabled={!keepAvailable}>
            Add to marked items
          </button>
        ) : (
          <button type="button" className="btn-quiet" onClick={onSignIn}>
            Sign in to mark
          </button>
        )}
      </div>
      <h2>{h.title || "Finding"}</h2>
      <p className="meta">
        Source newsletter date: {h.date_iso || h.email_date || "Not recorded"} ·{" "}
        <button type="button" className="linkish" onClick={() => onOpenEmail(h.email_id, h.excerpt)}>
          {h.email_title || `Email ${h.email_id}`}
        </button>
      </p>
      <blockquote className="excerpt">
        <MarkdownInline text={h.excerpt} />
      </blockquote>
      {h.why_relevant && (
        <p className="hit-why">
          <span className="hit-why-label">Why this matters</span>
          {h.why_relevant}
        </p>
      )}
    </article>
  );
}

const KEEP_TAGS: { value: string; label: string; slug: string }[] = [
  { value: "HIGH PRIORITY RESEARCH AREA", label: "High priority", slug: "high-priority" },
  { value: "STRONG CANDIDATE", label: "Strong", slug: "strong" },
  { value: "POSSIBLE CANDIDATE", label: "Possible", slug: "possible" },
];

function KeepHitPrompt({
  hit,
  categories,
  onAddCategory,
  onSave,
  onClose,
  canAdmin = false,
}: {
  hit: SearchHit;
  categories: Category[];
  onAddCategory: (name: string) => Promise<Category>;
  onSave: (body: {
    tag: string;
    category_id?: number;
    notes: string;
    important: boolean;
    shortlisted: boolean;
  }) => Promise<void>;
  onClose: () => void;
  canAdmin?: boolean;
}) {
  const [tag, setTag] = useState("");
  const [categoryId, setCategoryId] = useState<number | typeof UNCATEGORISED | "">("");
  const [adding, setAdding] = useState(false);
  const [notes, setNotes] = useState("");
  const [important, setImportant] = useState(true);
  const [shortlisted, setShortlisted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const activeCats = categories.filter((cat) => !cat.deprecated);

  const canSave = Boolean(tag && categoryId && (important || shortlisted) && !busy);

  async function save() {
    if (!canSave || categoryId === "") return;
    setBusy(true);
    setLocalError("");
    try {
      await onSave({
        tag,
        category_id: categoryId === UNCATEGORISED ? undefined : categoryId,
        notes: notes.trim(),
        important,
        shortlisted,
      });
    } catch (e) {
      setLocalError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <>
      <div className="email-backdrop" onClick={onClose} />
      <form
        className="comment-modal keep-modal"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <h2>Add to marked items</h2>
        <p className="meta">{hit.title || "This finding"}</p>

        <p className="prompt-category-label">How would you rank it?</p>
        <div className="segmented keep-tags">
          {KEEP_TAGS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              className={tag === opt.value ? "on" : ""}
              disabled={busy}
              onClick={() => setTag(opt.value)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className={`prompt-category ${categoryId ? "" : "missing"}`}>
          <span className="prompt-category-label">
            {categoryId ? "Category" : "Assign a category"}
          </span>
          {adding && canAdmin ? (
            <NewCategoryForm
              onSave={async (name) => {
                const cat = await onAddCategory(name);
                setCategoryId(cat.id);
                setAdding(false);
              }}
              onCancel={() => setAdding(false)}
            />
          ) : (
            <select
              value={categoryId}
              aria-label="Category"
              disabled={busy}
              onChange={(e) => {
                if (e.target.value === "__new__") {
                  setAdding(true);
                  return;
                }
                const value = e.target.value;
                setCategoryId(value === UNCATEGORISED || value === "" ? value : Number(value));
              }}
            >
              <option value="">Categorise…</option>
              {firebaseMode && <option value={UNCATEGORISED}>Uncategorised (for Admin review)</option>}
              {activeCats.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.name}
                </option>
              ))}
              {canAdmin && <option value="__new__">+ Add new category…</option>}
            </select>
          )}
        </div>

        <div className="keep-marks">
          <button
            type="button"
            className={`btn-important ${important ? "is-on" : ""}`}
            disabled={busy}
            onClick={() => setImportant((v) => !v)}
          >
            {important ? "Important" : "Mark Important"}
          </button>
          <button
            type="button"
            className={`btn-shortlist ${shortlisted ? "is-on" : ""}`}
            disabled={busy}
            onClick={() => setShortlisted((v) => !v)}
          >
            {shortlisted ? "Shortlisted for Probe" : "Shortlist for Probe"}
          </button>
        </div>

        <textarea
          rows={3}
          value={notes}
          disabled={busy}
          placeholder={
            shortlisted
              ? "Why is this worth a probe? (optional)"
              : "Why is this important? (optional)"
          }
          aria-label="Your comment"
          onChange={(e) => setNotes(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") onClose();
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) save();
          }}
        />
        {localError && <p className="err">{localError}</p>}
        <div className="comment-form-actions">
          <button type="submit" className="btn-primary" disabled={!canSave}>
            Add to marked items
          </button>
          <button type="button" className="btn-quiet" onClick={onClose} disabled={busy}>
            Cancel
          </button>
        </div>
      </form>
    </>
  );
}

function AuthChip({
  role,
  onSignIn,
  onSignOut,
}: {
  role: Role;
  onSignIn: () => void;
  onSignOut: () => void;
}) {
  if (role === "viewer") {
    return (
      <div className="auth-chip signed-in">
        <span className="auth-role">Viewer</span>
        <button type="button" className="linkish" onClick={onSignIn}>
          Switch role
        </button>
        <button type="button" className="linkish" onClick={onSignOut}>
          Sign out
        </button>
      </div>
    );
  }
  return (
    <div className="auth-chip signed-in">
      <span className="auth-role">{role === "admin" ? "Admin" : "Analyst"}</span>
      <button type="button" className="linkish" onClick={onSignIn}>
        Switch role
      </button>
      <button type="button" className="linkish" onClick={onSignOut}>
        Sign out
      </button>
    </div>
  );
}

function SignInForm({
  authMeta,
  onUnlock,
  onCancel,
  onGoogleSignIn,
  onGoogleSignOut,
  requireAccess = false,
}: {
  authMeta: AuthStatus | null;
  onUnlock: (token: string) => Promise<void>;
  onCancel?: () => void;
  onGoogleSignIn?: () => Promise<void>;
  onGoogleSignOut?: () => Promise<void>;
  requireAccess?: boolean;
}) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState("");
  const [mode, setMode] = useState<"viewer" | "analyst" | "admin">(
    requireAccess ? "viewer" : "analyst",
  );

  async function submit() {
    const needsGoogle = firebaseMode && !authMeta?.google_signed_in;
    if (busy || (!needsGoogle && !token.trim())) return;
    setBusy(true);
    setLocalError("");
    try {
      if (needsGoogle) await onGoogleSignIn?.();
      else {
        await onUnlock(token.trim());
        setToken("");
      }
    } catch (e) {
      setLocalError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (firebaseMode) {
    const signedIn = !!authMeta?.google_signed_in;
    const blocked = authMeta?.assigned_role === "revoked";
    return (
      <form
        className={requireAccess ? "sign-in-form" : "comment-modal sign-in-modal sign-in-form"}
        onSubmit={(event) => { event.preventDefault(); void submit(); }}
      >
        {!requireAccess && <h2>Switch role</h2>}
        {signedIn && !blocked && (
          <label className="sign-in-label">
            Role token
            <input
              type="password"
              autoComplete="off"
              value={token}
              onChange={(event) => setToken(event.target.value)}
              disabled={busy}
            />
          </label>
        )}
        {localError && <p className="err" role="alert">{localError}</p>}
        <div className="comment-form-actions">
          {!blocked && (
            <button type="submit" className="btn-primary" disabled={busy || (signedIn && !token.trim())}>
              {busy ? "Checking…" : signedIn ? "Unlock role" : "Continue with Google"}
            </button>
          )}
          {requireAccess && signedIn && (
            <button type="button" className="btn-quiet" onClick={onGoogleSignOut} disabled={busy}>Sign out</button>
          )}
          {onCancel && <button type="button" className="btn-quiet" onClick={onCancel}>Cancel</button>}
        </div>
      </form>
    );
  }

  return (
    <div className={requireAccess ? "sign-in-form" : "comment-modal sign-in-modal sign-in-form"}>
      {!requireAccess && <h2>Switch role</h2>}
      <p className="meta">
        Paste a token from <code>.env</code>
        {requireAccess
          ? ". Viewer can browse; analyst can mark and sync; admin can edit research context."
          : " to change role."}
      </p>
      <div className="segmented sign-in-modes">
        {(
          [
            ["viewer", "Viewer"],
            ["analyst", "Analyst"],
            ["admin", "Admin"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            className={mode === id ? "on" : ""}
            onClick={() => setMode(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <p className="sign-in-hint">
        {mode === "admin"
          ? "Admin can edit research priorities, past probes, and categories. Changes apply to new newsletters only."
          : mode === "analyst"
            ? "Analyst can mark items, sync the inbox, and extract."
            : "Viewer can browse candidates and run AI search, but cannot edit."}
      </p>
      {authMeta && mode === "viewer" && !authMeta.viewer_token_set && (
        <p className="err">VIEWER_TOKEN is not set in .env yet.</p>
      )}
      {authMeta && mode === "analyst" && !authMeta.analyst_token_set && (
        <p className="err">ANALYST_TOKEN is not set in .env yet.</p>
      )}
      {authMeta && mode === "admin" && !authMeta.admin_token_set && (
        <p className="err">ADMIN_TOKEN is not set in .env yet.</p>
      )}
      <label className="sign-in-label">
        {mode === "admin" ? "Admin token" : mode === "analyst" ? "Analyst token" : "Viewer token"}
        <input
          type="password"
          autoFocus
          value={token}
          placeholder="Paste token"
          aria-label="Access token"
          disabled={busy}
          onChange={(e) => setToken(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") submit();
            if (e.key === "Escape" && onCancel) onCancel();
          }}
        />
      </label>
      {localError && <p className="err">{localError}</p>}
      <div className="comment-form-actions">
        <button
          type="button"
          className="btn-primary"
          disabled={busy || !token.trim()}
          onClick={submit}
        >
          {busy ? "Checking…" : "Sign in"}
        </button>
        {onCancel && (
          <button type="button" className="btn-quiet" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

function SignInModal({
  authMeta,
  onUnlock,
  onClose,
}: {
  authMeta: AuthStatus | null;
  onUnlock: (token: string) => Promise<void>;
  onClose: () => void;
}) {
  return (
    <>
      <div className="email-backdrop" onClick={onClose} />
      <SignInForm authMeta={authMeta} onUnlock={onUnlock} onCancel={onClose} />
    </>
  );
}

function AdminPanel({
  id,
  title,
  count,
  openId,
  setOpenId,
  children,
}: {
  id: string;
  title: string;
  count?: number;
  openId: string | null;
  setOpenId: (id: string | null) => void;
  children: React.ReactNode;
}) {
  const open = openId === id;
  return (
    <section className={`admin-panel ${open ? "open" : ""}`}>
      <button
        type="button"
        className="admin-panel-head"
        aria-expanded={open}
        onClick={() => setOpenId(open ? null : id)}
      >
        <span className="admin-panel-title">{title}</span>
        {typeof count === "number" ? <span className="admin-panel-count">{count}</span> : null}
        <span className="admin-panel-chevron" aria-hidden>
          {open ? "▾" : "▸"}
        </span>
      </button>
      {open && <div className="admin-panel-body">{children}</div>}
    </section>
  );
}

function InfoTip({ text }: { text: string }) {
  return (
    <span className="info-tip">
      <button type="button" className="info-tip-btn" aria-label="More information">
        i
      </button>
      <span className="info-tip-bubble" role="tooltip">
        {text}
      </span>
    </span>
  );
}

function formatJsonish(text: string): string {
  const t = text.trim();
  if (!t) return "";
  try {
    return JSON.stringify(JSON.parse(t), null, 2);
  } catch {
    return text;
  }
}

function RoleAssignments() {
  const [assignments, setAssignments] = useState<RoleAssignment[]>([]);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<AssignedRole>("viewer");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let active = true;
    roleAssignments()
      .then((rows) => { if (active) setAssignments(rows); })
      .catch((error: Error) => { if (active) setError(error.message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function save() {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const saved = await saveRoleAssignment(email, role);
      setAssignments((rows) => [
        ...rows.filter((row) => row.email !== saved.email),
        saved,
      ].sort((a, b) => a.email.localeCompare(b.email)));
      setNotice(role === "revoked" ? `Access removed for ${saved.email}.` : `Role saved for ${saved.email}.`);
      setEmail("");
      setRole("viewer");
    } catch (error) {
      setError((error as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <p className="admin-panel-lead">Assign a role to the email address the person uses to sign in with Google. They’ll need the matching role token.</p>
      <form className="admin-add-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <label className="sign-in-label">
          Google account email
          <input type="email" value={email} maxLength={254} required disabled={saving} onChange={(event) => setEmail(event.target.value)} />
        </label>
        <label className="sign-in-label">
          App role
          <select value={role} disabled={saving} onChange={(event) => setRole(event.target.value as AssignedRole)}>
            <option value="viewer">Viewer</option>
            <option value="analyst">Analyst</option>
            <option value="admin">Admin</option>
            <option value="revoked">Revoke access</option>
          </select>
        </label>
        <button type="submit" className="btn-primary" disabled={saving || !email.trim()}>{saving ? "Saving…" : "Save role"}</button>
      </form>
      {error && <p role="alert" className="err">{error}</p>}
      {notice && <p role="status" className="admin-saved">{notice}</p>}
      {loading ? <p role="status">Loading assignments…</p> : assignments.length > 0 ? (
        <ul className="admin-cat-list">
          {assignments.map((entry) => (
            <li key={entry.email}>
              <span>{entry.email} · {entry.role === "revoked" ? "Access revoked" : entry.role}</span>
              <button type="button" className="btn-quiet" disabled={saving} aria-label={`Edit role for ${entry.email}`}
                onClick={() => { setEmail(entry.email); setRole(entry.role); }}>
                Edit
              </button>
            </li>
          ))}
        </ul>
      ) : !error && <p>No email assignments yet.</p>}
    </>
  );
}

function AdminView({
  categories,
  setCategories,
  processingAvailable,
  setError,
  error,
}: {
  categories: Category[];
  processingAvailable: boolean;
  setCategories: React.Dispatch<React.SetStateAction<Category[]>>;
  setError: (s: string) => void;
  error: string;
}) {
  const [ctx, setCtx] = useState<ResearchContext | null>(null);
  const [openPanel, setOpenPanel] = useState<string | null>("priorities");
  const [note, setNote] = useState("");
  const [newCat, setNewCat] = useState("");
  const [logs, setLogs] = useState<LlmLogSummary[]>([]);
  const [logDetail, setLogDetail] = useState<LlmLogDetail | null>(null);
  const [logKind, setLogKind] = useState("extract");
  const [busy, setBusy] = useState(false);

  // Manual add forms
  const [priName, setPriName] = useState("");
  const [priDesc, setPriDesc] = useState("");
  const [probeUrl, setProbeUrl] = useState("");
  const [probeText, setProbeText] = useState("");
  const [probeFile, setProbeFile] = useState<File | null>(null);
  const [probeFileKey, setProbeFileKey] = useState(0);
  const [addingProbe, setAddingProbe] = useState(false);
  const [artTitle, setArtTitle] = useState("");
  const [artDesc, setArtDesc] = useState("");
  const [artUrl, setArtUrl] = useState("");
  const [nuText, setNuText] = useState("");
  const [openPriorityId, setOpenPriorityId] = useState<number | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftDesc, setDraftDesc] = useState("");
  const [confirmPriority, setConfirmPriority] = useState<ResearchPriority | null>(null);

  const reload = useCallback(async () => {
    const next = await api.researchContext();
    setCtx(next);
  }, []);

  useEffect(() => {
    reload().catch((e: Error) => setError(e.message));
  }, [reload, setError]);

  useEffect(() => {
    if (openPanel !== "logs") return;
    api
      .llmLogs({ kind: logKind || undefined, limit: 40 })
      .then(setLogs)
      .catch((e: Error) => setError(e.message));
  }, [openPanel, logKind, setError]);

  async function run(action: () => Promise<unknown>, okMsg: string): Promise<boolean> {
    setBusy(true);
    setNote("");
    try {
      await action();
      await reload();
      setNote(okMsg);
      setError("");
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function addCat() {
    const name = newCat.trim();
    if (!name) return;
    await run(async () => {
      const cat = await api.addCategory(name);
      setCategories((prev) => {
        if (prev.some((c) => c.id === cat.id)) return prev;
        return [...prev, cat].sort(
          (a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name),
        );
      });
      setNewCat("");
    }, "Category added. Applies to new extractions only.");
  }

  async function toggleDeprecated(cat: Category) {
    await run(async () => {
      const updated = await api.patchCategory(cat.id, { deprecated: !cat.deprecated });
      setCategories((prev) => prev.map((c) => (c.id === cat.id ? updated : c)));
    }, "Category updated. Old assignments are unchanged.");
  }

  if (!ctx) {
    return <p className="job-idle">Loading research context…</p>;
  }

  const ingestTip =
    "Paste a blog or docs URL and the LLM drafts a title plus a 2–3 sentence description from the page text. Images and video are not supported. You can also type the title and description yourself.";

  const probeAddTip =
    "Use only one input. Paste a text description, or paste a URL (a docs page or a blog — only the text is pulled from the page), or upload a PDF. Submit sends that input to an LLM, which writes the probe topic and a short description. The date is set to today; you can edit it on the probe afterwards.";

  const probeTextOn = probeText.trim().length > 0;
  const probeUrlOn = probeUrl.trim().length > 0;
  const probeChoices = Number(probeTextOn) + Number(probeUrlOn) + Number(probeFile != null);
  const probeTextReady = !probeTextOn || probeText.trim().length >= 40;
  const canSubmitProbe = processingAvailable && !addingProbe && !busy && probeChoices === 1 && probeTextReady;

  return (
    <div className="admin-view">
      {firebaseMode && (
        <AdminPanel id="access" title="User access" openId={openPanel} setOpenId={setOpenPanel}>
          {openPanel === "access" && <RoleAssignments />}
        </AdminPanel>
      )}
      <div className="admin-banner" role="status">
        <strong>Changes apply to new newsletters only.</strong> Editing research context or
        categories does not re-analyse emails already in the database and never wipes marks or
        comments. Open a panel below to edit that section.
      </div>
      {error && <p className="err">{error}</p>}
      {note && <p className="admin-saved">{note}</p>}

      <AdminPanel
        id="priorities"
        title="Higher-priority research areas"
        count={ctx.priority_areas.length}
        openId={openPanel}
        setOpenId={setOpenPanel}
      >
        <p className="admin-panel-lead">
          Name and description are separate fields. Matching candidates can be tagged High
          Priority when they also have a hands-on path.
        </p>
        <ul className="admin-item-list">
          {ctx.priority_areas.map((p: ResearchPriority) => {
            const open = openPriorityId === p.id;
            return (
              <li key={p.id} className="admin-priority-item">
                <div className="admin-priority-head">
                  <p className="admin-priority-name">{p.name}</p>
                  {!open && (
                    <button
                      type="button"
                      className="admin-priority-edit"
                      onClick={() => {
                        setOpenPriorityId(p.id);
                        setDraftName(p.name);
                        setDraftDesc(p.description);
                      }}
                    >
                      Edit
                    </button>
                  )}
                </div>
                {open && (
                  <div className="admin-priority-editor">
                    <label className="sign-in-label">
                      Name
                      <input
                        value={draftName}
                        aria-label={`${p.name} title`}
                        onChange={(e) => setDraftName(e.target.value)}
                      />
                    </label>
                    <label className="sign-in-label">
                      Description
                      <textarea
                        rows={4}
                        value={draftDesc}
                        aria-label={`${p.name} description`}
                        onChange={(e) => setDraftDesc(e.target.value)}
                      />
                    </label>
                    <div className="admin-priority-actions">
                      <button
                        type="button"
                        className="btn-primary"
                        disabled={busy || !draftName.trim()}
                        onClick={() => {
                          const name = draftName.trim();
                          run(
                            () =>
                              api.patchPriority(p.id, {
                                name,
                                description: draftDesc,
                              }),
                            "Priority updated.",
                          ).then((ok) => {
                            if (ok) setOpenPriorityId(null);
                          });
                        }}
                      >
                        Save edits
                      </button>
                      <button
                        type="button"
                        className="btn-delete"
                        disabled={busy}
                        onClick={() => setConfirmPriority(p)}
                      >
                        Delete area
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <form
          className="admin-add-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!priName.trim()) return;
            run(async () => {
              await api.createPriority({ name: priName, description: priDesc });
              setPriName("");
              setPriDesc("");
            }, "Priority added.");
          }}
        >
          <input
            value={priName}
            onChange={(e) => setPriName(e.target.value)}
            placeholder="Area name"
            aria-label="New priority name"
          />
          <textarea
            rows={2}
            value={priDesc}
            onChange={(e) => setPriDesc(e.target.value)}
            placeholder="Description"
            aria-label="New priority description"
          />
          <button type="submit" className="btn-primary" disabled={busy || !priName.trim()}>
            Add area
          </button>
        </form>
      </AdminPanel>

      <AdminPanel
        id="probes"
        title="Previous Genie probes"
        count={ctx.probes.length}
        openId={openPanel}
        setOpenId={setOpenPanel}
      >
        <p className="admin-panel-lead">
          Short descriptions of past hands-on investigations. Set the date on probes
          that were added before dates were recorded.
        </p>
        <ul className="admin-item-list">
          {ctx.probes.map((p: ResearchItem) => (
            <li key={p.id}>
              <details>
                <summary>
                  <span className="probe-summary-title">{p.title}</span>
                  <input
                    className="probe-date-input"
                    type="date"
                    key={`${p.id}-${p.probe_date ?? ""}`}
                    defaultValue={p.probe_date ?? ""}
                    aria-label={`Date for ${p.title}`}
                    disabled={busy}
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => e.stopPropagation()}
                    onChange={(e) => {
                      const next = e.target.value;
                      run(
                        () => api.patchProbe(p.id, { probe_date: next || null }),
                        next ? "Probe date saved." : "Probe date cleared.",
                      );
                    }}
                  />
                </summary>
                <textarea
                  rows={4}
                  defaultValue={p.description}
                  onBlur={(e) => {
                    if (e.target.value === p.description) return;
                    run(
                      () => api.patchProbe(p.id, { description: e.target.value }),
                      "Probe updated.",
                    );
                  }}
                />
                <input
                  defaultValue={p.title}
                  onBlur={(e) => {
                    if (e.target.value.trim() === p.title) return;
                    run(() => api.patchProbe(p.id, { title: e.target.value }), "Probe renamed.");
                  }}
                />
                {p.source_url && <p className="meta">Source: {p.source_url}</p>}
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={busy}
                  onClick={() => run(() => api.deleteProbe(p.id), "Probe removed.")}
                >
                  Remove
                </button>
              </details>
            </li>
          ))}
        </ul>
        <form
          className="admin-ingest"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSubmitProbe) return;
            setAddingProbe(true);
            void run(async () => {
              const today = todayISO();
              if (probeText.trim()) {
                await api.ingestProbeText(probeText.trim(), today);
              } else if (probeUrl.trim()) {
                await api.ingestProbeUrl(probeUrl.trim(), today);
              } else if (probeFile) {
                await api.ingestProbePdf(probeFile, today);
              }
              setProbeText("");
              setProbeUrl("");
              setProbeFile(null);
              setProbeFileKey((k) => k + 1);
            }, "Probe added. Review it in the list above.").finally(() => setAddingProbe(false));
          }}
        >
          <p className="field-label">
            Add probe <InfoTip text={probeAddTip} />
          </p>
          {!processingAvailable && <p role="status">AI summaries are unavailable until the processing worker is connected.</p>}
          <p className="probe-add-lead">
            Paste text, or add a URL, or upload a PDF file. Use only one.
          </p>
          <p className="probe-or">Paste text</p>
          <textarea
            rows={4}
            value={probeText}
            onChange={(e) => setProbeText(e.target.value)}
            placeholder="Paste a text description of the probe"
            aria-label="Probe description text"
            disabled={addingProbe}
          />
          <p className="probe-or">Or paste a URL</p>
          <input
            value={probeUrl}
            onChange={(e) => setProbeUrl(e.target.value)}
            placeholder="https://… blog or docs page"
            aria-label="Probe source URL"
            disabled={addingProbe}
          />
          <p className="probe-or">Or upload a PDF file</p>
          <label className="admin-file">
            {probeFile ? probeFile.name : "Choose a PDF"}
            <input
              key={probeFileKey}
              type="file"
              accept="application/pdf,.pdf"
              disabled={addingProbe}
              onChange={(e) => setProbeFile(e.target.files?.[0] ?? null)}
            />
          </label>
          {probeChoices > 1 && (
            <p className="probe-add-hint">Use only one: pasted text, a URL, or a PDF.</p>
          )}
          {probeChoices === 1 && probeText.trim().length > 0 && probeText.trim().length < 40 && (
            <p className="probe-add-hint">
              Paste a few more sentences so a description can be written.
            </p>
          )}
          <button type="submit" className="btn-primary" disabled={!canSubmitProbe}>
            {addingProbe ? "Submitting…" : "Submit"}
          </button>
          {addingProbe && (
            <div className="probe-add-progress" role="status" aria-live="polite">
              <p>Writing the probe description…</p>
              <div className="progress-track" aria-hidden="true">
                <div className="progress-fill indeterminate" />
              </div>
            </div>
          )}
        </form>
      </AdminPanel>

      <AdminPanel
        id="artifacts"
        title="Related Genie artifacts"
        count={ctx.artifacts.length}
        openId={openPanel}
        setOpenId={setOpenPanel}
      >
        <p className="admin-panel-lead">
          Guides, architectures, and other Genie work the scout should know about.{" "}
          <InfoTip text={ingestTip} />
        </p>
        <ul className="admin-item-list">
          {ctx.artifacts.map((a: ResearchItem) => (
            <li key={a.id}>
              <details>
                <summary>
                  {a.title}
                  {a.source_kind !== "manual" ? (
                    <span className="admin-source-tag">{a.source_kind}</span>
                  ) : null}
                </summary>
                <textarea
                  rows={4}
                  defaultValue={a.description}
                  onBlur={(e) => {
                    if (e.target.value === a.description) return;
                    run(
                      () => api.patchArtifact(a.id, { description: e.target.value }),
                      "Artifact updated.",
                    );
                  }}
                />
                <input
                  defaultValue={a.title}
                  onBlur={(e) => {
                    if (e.target.value.trim() === a.title) return;
                    run(
                      () => api.patchArtifact(a.id, { title: e.target.value }),
                      "Artifact renamed.",
                    );
                  }}
                />
                {a.source_url && <p className="meta">Source: {a.source_url}</p>}
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={busy}
                  onClick={() => run(() => api.deleteArtifact(a.id), "Artifact removed.")}
                >
                  Remove
                </button>
              </details>
            </li>
          ))}
        </ul>
        <form
          className="admin-add-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!artTitle.trim()) return;
            run(async () => {
              await api.createArtifact({ title: artTitle, description: artDesc });
              setArtTitle("");
              setArtDesc("");
            }, "Artifact added manually.");
          }}
        >
          <p className="field-label">Add manually</p>
          <input
            value={artTitle}
            onChange={(e) => setArtTitle(e.target.value)}
            placeholder="Title"
          />
          <textarea
            rows={2}
            value={artDesc}
            onChange={(e) => setArtDesc(e.target.value)}
            placeholder="2–3 sentence description"
          />
          <button type="submit" className="btn-primary" disabled={busy || !artTitle.trim()}>
            Add artifact
          </button>
        </form>
        <div className="admin-ingest">
          <p className="field-label">
            Or draft from a URL <InfoTip text={ingestTip} />
          </p>
          <div className="admin-ingest-row">
            <input
              value={artUrl}
              onChange={(e) => setArtUrl(e.target.value)}
              placeholder="https://… blog, GitHub, docs"
              aria-label="Artifact source URL"
            />
            <button
              type="button"
              className="btn-primary"
              disabled={!processingAvailable || busy || !artUrl.trim()}
              onClick={() =>
                run(async () => {
                  await api.ingestArtifactUrl(artUrl.trim());
                  setArtUrl("");
                }, "Artifact drafted from URL and saved.")
              }
            >
              Analyse URL
            </button>
          </div>
        </div>
      </AdminPanel>

      <AdminPanel
        id="not-useful"
        title="Generally not useful"
        count={ctx.not_useful.length}
        openId={openPanel}
        setOpenId={setOpenPanel}
      >
        <ul className="admin-item-list">
          {ctx.not_useful.map((n: ResearchNotUseful) => (
            <li key={n.id} className="admin-inline-row">
              <input
                defaultValue={n.text}
                onBlur={(e) => {
                  if (e.target.value.trim() === n.text) return;
                  run(
                    () => api.patchNotUseful(n.id, e.target.value),
                    "Not-useful item updated.",
                  );
                }}
              />
              <button
                type="button"
                className="btn-quiet"
                disabled={busy}
                onClick={() => run(() => api.deleteNotUseful(n.id), "Item removed.")}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
        <form
          className="admin-add-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!nuText.trim()) return;
            run(async () => {
              await api.createNotUseful(nuText);
              setNuText("");
            }, "Item added.");
          }}
        >
          <input
            value={nuText}
            onChange={(e) => setNuText(e.target.value)}
            placeholder="e.g. funding or market dynamics"
          />
          <button type="submit" className="btn-primary" disabled={busy || !nuText.trim()}>
            Add
          </button>
        </form>
      </AdminPanel>

      <AdminPanel
        id="categories"
        title="Categories"
        count={categories.length}
        openId={openPanel}
        setOpenId={setOpenPanel}
      >
        <p className="admin-panel-lead">
          New categories and deprecations affect <strong>new</strong> extractions only. Old
          candidates keep their existing category.
        </p>
        <ul className="admin-cat-list">
          {categories.map((cat) => (
            <li key={cat.id} className={cat.deprecated ? "deprecated" : ""}>
              <span>
                {cat.name}
                {cat.deprecated ? " · deprecated" : ""}
              </span>
              <button
                type="button"
                className="btn-quiet"
                disabled={busy}
                onClick={() => toggleDeprecated(cat)}
              >
                {cat.deprecated ? "Restore for new mail" : "Deprecate for new mail"}
              </button>
            </li>
          ))}
        </ul>
        <form
          className="new-cat-form"
          onSubmit={(e) => {
            e.preventDefault();
            addCat();
          }}
        >
          <input
            value={newCat}
            onChange={(e) => setNewCat(e.target.value)}
            placeholder="New category name"
            aria-label="New category name"
          />
          <button type="submit" disabled={busy || !newCat.trim()}>
            Add category
          </button>
        </form>
      </AdminPanel>

      <AdminPanel
        id="prompt"
        title="Live prompt preview"
        openId={openPanel}
        setOpenId={setOpenPanel}
      >
        <p className="admin-panel-lead">
          Exact research-context block currently composed for the extractor (from the database).
        </p>
        {ctx.prompt_preview
          ? <pre className="admin-pre">{ctx.prompt_preview}</pre>
          : <p>No prompt preview is available yet.</p>}
      </AdminPanel>

      <AdminPanel
        id="logs"
        title="LLM call logs"
        count={logs.length}
        openId={openPanel}
        setOpenId={setOpenPanel}
      >
        <p className="admin-panel-lead">
          Instructions, newsletter (or source text), and model output are stored separately for
          each call.
        </p>
        <div className="segmented">
          {[
            { id: "extract", label: "Extractions" },
            { id: "probe_ingest", label: "Probe ingest" },
            { id: "artifact_ingest", label: "Artifact ingest" },
            { id: "", label: "All" },
          ].map((opt) => (
            <button
              key={opt.id || "all"}
              type="button"
              className={logKind === opt.id ? "on" : ""}
              onClick={() => setLogKind(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <ul className="admin-log-list">
          {logs.map((log) => (
            <li key={log.id}>
              <button
                type="button"
                className="admin-log-row"
                onClick={() =>
                  api
                    .llmLog(log.id)
                    .then(setLogDetail)
                    .catch((e: Error) => setError(e.message))
                }
              >
                <span className="admin-log-kind">{log.kind}</span>
                <span className="admin-log-when">
                  {log.created_at ? new Date(log.created_at).toLocaleString() : ""}
                </span>
                <span className="admin-log-preview">{log.input_preview || "—"}</span>
              </button>
            </li>
          ))}
          {logs.length === 0 && <li className="meta">No logs yet for this filter.</li>}
        </ul>
      </AdminPanel>

      {logDetail && (
        <>
          <div className="email-backdrop" onClick={() => setLogDetail(null)} />
          <div className="comment-modal admin-log-modal">
            <h2>LLM call #{logDetail.id}</h2>
            <p className="meta">
              {logDetail.kind}
              {logDetail.email_id ? ` · email ${logDetail.email_id}` : ""}
              {logDetail.model ? ` · ${logDetail.model}` : ""}
              {logDetail.created_at
                ? ` · ${new Date(logDetail.created_at).toLocaleString()}`
                : ""}
            </p>
            <div className="admin-log-section">
              <h3>Instructions</h3>
              <pre className="admin-pre">{logDetail.instructions_text}</pre>
            </div>
            <div className="admin-log-section">
              <h3>Input (newsletter or source)</h3>
              <pre className="admin-pre">{logDetail.input_text}</pre>
            </div>
            <div className="admin-log-section">
              <h3>Model output</h3>
              <pre className="admin-pre">{formatJsonish(logDetail.output_text)}</pre>
            </div>
            <button type="button" className="btn-primary" onClick={() => setLogDetail(null)}>
              Close
            </button>
          </div>
        </>
      )}
      {confirmPriority && (
        <ConfirmDialog
          title="Delete this research area?"
          body={`“${confirmPriority.name}” will be left out of future prompts. Existing newsletter marks stay as they are.`}
          confirmLabel="Delete area"
          onCancel={() => setConfirmPriority(null)}
          onConfirm={async () => {
            const id = confirmPriority.id;
            await run(
              () => api.deletePriority(id),
              "Priority removed from future prompts.",
            );
            setConfirmPriority(null);
            setOpenPriorityId((current) => (current === id ? null : current));
          }}
        />
      )}
    </div>
  );
}

/** Which mailbox the newsletters are forwarded to, and whether the daily pull is on. */
function InboxStatus({ settings }: { settings: SettingsStatus | null }) {
  if (!settings) {
    return <span className="inbox-chip">Checking inbox…</span>;
  }
  if (!settings.inbox_configured) {
    return <span className="inbox-chip warn">{firebaseMode ? "Inbox sync unavailable" : "Set up the dedicated inbox in .env"}</span>;
  }
  const schedule = settings.inbox_enabled
    ? `auto daily at ${syncHourLabel(settings.sync_hour, settings.sync_timezone)}`
    : "daily pull off";
  return (
    <span
      className={`inbox-chip ${settings.inbox_enabled ? "ok" : "warn"}`}
      title={`${settings.inbox_host} · ${settings.inbox_folder}${
        settings.allowed_from.length ? ` · from ${settings.allowed_from.join(", ")}` : ""
      }`}
    >
      Inbox · {settings.inbox_email || "configured"} · {schedule}
    </span>
  );
}
