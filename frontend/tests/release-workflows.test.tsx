// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../src/App";
import type { AuthStatus, Candidate, Category, EmailDetail, IdeaSearchDetail, Job, Role, SettingsStatus } from "../src/api";
import type { CandidateScope } from "../src/firebaseApi";
import type { AssignedRole, RoleAssignment } from "../src/firebaseClient";

const app = vi.hoisted(() => ({
  auth: { role: "locked", google_signed_in: false, viewer_token_set: false, analyst_token_set: false, admin_token_set: false } as AuthStatus,
  candidates: [] as Candidate[],
  categories: [] as Category[],
  connected: false,
  watchJob: vi.fn(),
  watchSearch: vi.fn(),
  watchCandidates: vi.fn(),
  readQueueOverview: vi.fn(),
  roleAssignments: vi.fn(),
  saveRoleAssignment: vi.fn(),
  searchDatabase: vi.fn(),
  readMarkedCategoryCounts: vi.fn(async (_categories: Category[]) => ({ total: 2, counts: { "1": 1, "2": 1 } })),
  api: {
    authStatus: vi.fn(),
    unlock: vi.fn(),
    stats: vi.fn(),
    settings: vi.fn(),
    activeJob: vi.fn(),
    patchCandidate: vi.fn(),
    email: vi.fn(),
    sync: vi.fn(),
    addCategory: vi.fn(),
    patchCategory: vi.fn(),
    searches: vi.fn(),
    search: vi.fn(),
    searchPreview: vi.fn(),
    createSearch: vi.fn(),
    deleteSearch: vi.fn(),
    researchContext: vi.fn(),
    createPriority: vi.fn(),
    createNotUseful: vi.fn(),
    llmLogs: vi.fn(),
    llmLog: vi.fn(),
    ingestProbeText: vi.fn(),
  },
}));

vi.mock("../src/firebaseApi", () => ({
  firebaseApi: app.api,
  candidatePageSize: 50,
  watchCandidates: app.watchCandidates,
  readQueueOverview: app.readQueueOverview,
  watchCategories: (update: (categories: Category[]) => void) => {
    update(app.categories);
    return () => {};
  },
  searchDatabaseCandidates: app.searchDatabase,
  readMarkedCategoryCounts: app.readMarkedCategoryCounts,
  readCandidateCategoryIds: async () => new Map<number, number | null>(),
  watchJob: app.watchJob,
  watchSearch: app.watchSearch,
  watchSettings: (update: (value: SettingsStatus) => void) => {
    let active = true;
    void app.api.settings().then((value: SettingsStatus) => { if (active) update(value); });
    return () => { active = false; };
  },
}));

vi.mock("../src/firebaseClient", () => ({
  firebaseMode: true,
  roleAssignments: app.roleAssignments,
  saveRoleAssignment: app.saveRoleAssignment,
  watchOwnRoleAssignment: () => () => {},
  signInWithGoogle: async () => {
    app.auth.google_signed_in = true;
    return { ...app.auth };
  },
  firebaseSignOut: async () => {
    app.auth = { ...app.auth, role: "locked", google_signed_in: false };
  },
}));

function fixture(id: number, date: string, marks: Partial<Candidate> = {}): Candidate {
  return {
    id, email_id: id, tag: "STRONG CANDIDATE", tag_slug: "strong", topic: `Fixture candidate ${id}`,
    main_idea: "Compare retrieval quality", excerpt: "Dataset link", email_title: `Fixture newsletter ${id}`,
    email_date: date, date_iso: date, from_addr: "fixture@example.test",
    category_id: id % 2 ? 1 : 2, category_name: id % 2 ? "Agent evaluation" : "Archive",
    important: false, shortlisted: false, deleted: false, processed: false, notes: "", marked_at: "",
    ...marks,
  };
}

const newsletter: EmailDetail = {
  id: 1, subject: "Fixture newsletter 1", from_addr: "fixture@example.test",
  date_raw: "2020-06-15", date_iso: "2020-06-15", body_md: "Synthetic newsletter body.",
  extraction_status: "done", extraction_error: null,
};

const historicSearch: IdeaSearchDetail = {
  id: 1, question: "How do we measure retrieval?", date_from: "2020-06-01", date_to: "2020-06-15",
  status: "done", emails_total: 2, chunks_total: 1, chunks_done: 1, chunks_failed: 0, hits_total: 1,
  error: null, created_at: "2020-06-16T00:00:00Z", finished_at: "2020-06-16T00:02:00Z",
  phase: "done", listed: 2, new_emails: 0, skipped: 0, current: 1,
  hits: [{ id: 1, email_id: 1, relevance: "direct", title: "Fixture search finding", excerpt: "Dataset link",
    why_relevant: "The report measures retrieval", email_title: "Fixture newsletter 1",
    email_date: "2020-06-15", date_iso: "2020-06-15", candidate_id: 1 }],
};

const syncJob: Job = {
  id: 123, kind: "sync", status: "queued", payload: {}, progress: {}, error: null,
  created_at: "2020-06-16T00:00:00Z", finished_at: null,
};

function openApp(role: Role = "viewer") {
  app.auth.role = role;
  app.auth.google_signed_in = role !== "locked";
  render(<App />);
  return userEvent.setup();
}

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  app.auth = { ...app.auth, role: "locked", google_signed_in: false };
  app.connected = false;
  app.roleAssignments.mockResolvedValue([]);
  app.saveRoleAssignment.mockImplementation(async (email: string, role: AssignedRole): Promise<RoleAssignment> => ({
    email: email.toLowerCase(), role,
  }));
  app.categories = [
    {id: 1, name: "Agent evaluation", is_default: true, sort_order: 0, deprecated: false},
    {id: 2, name: "Archive", is_default: false, sort_order: 1, deprecated: true},
  ];
  app.candidates = Array.from({length: 50}, (_, index) => fixture(index + 1, "2020-06-15"));
  app.candidates.push(
    fixture(51, "2020-06-01"),
    fixture(52, "2020-06-01", { important: true, processed: true, marked_at: "2020-06-02T00:00:00Z" }),
    fixture(53, "2020-06-01", { shortlisted: true, processed: true, marked_at: "2020-06-01T00:00:00Z" }),
  );
  app.watchCandidates.mockImplementation((_categories: Category[], update: (rows: Candidate[]) => void, _error: unknown, scope: CandidateScope) => {
    const rows = scope === "marked" || scope === "uncategorised-marked"
      ? app.candidates.filter((item) => !item.deleted && (item.important || item.shortlisted) &&
          (scope === "marked" || item.category_id === null))
      : typeof scope === "object"
        ? app.candidates.filter((item) =>
          (!scope.unprocessedOnly || !item.processed) &&
          (!scope.from || item.date_iso >= scope.from) && (!scope.to || item.date_iso <= scope.to))
        : app.candidates;
    update(rows);
    return () => {};
  });
  app.api.authStatus.mockImplementation(async () => ({...app.auth}));
  app.api.unlock.mockImplementation(async (token: string) => {
    if (token !== "valid-viewer") throw new Error("This role token is invalid or has been revoked.");
    app.auth.role = "viewer";
    return {...app.auth};
  });
  app.api.stats.mockResolvedValue({
    date_from: "2020-06-01", date_to: "2020-06-15", emails: 53,
    candidates: 53, deleted: 0, important: 1, shortlisted: 1, marked: 2, unprocessed: 51,
  });
  app.readQueueOverview.mockImplementation(() => app.api.stats());
  app.api.settings.mockImplementation(async () => ({
    inbox_configured: app.connected, inbox_enabled: false, inbox_email: null,
    inbox_host: "imap.example.test", inbox_folder: "INBOX", allowed_from: [],
    openai_configured: app.connected, worker_available: app.connected,
  }));
  app.api.activeJob.mockResolvedValue(null);
  app.api.email.mockResolvedValue(newsletter);
  app.api.patchCandidate.mockImplementation(async (id: number, fields: Partial<Candidate>) => {
    const old = app.candidates.find((item) => item.id === id)!;
    const updated = {...old, ...fields};
    updated.processed = updated.important || updated.shortlisted || updated.deleted;
    app.candidates = app.candidates.map((item) => item.id === id ? updated : item);
    return updated;
  });
  app.api.addCategory.mockImplementation(async (name: string) => {
    const category = {id: 3, name, is_default: false, sort_order: 2, deprecated: false};
    app.categories = [...app.categories, category];
    return category;
  });
  app.searchDatabase.mockImplementation(async (text: string) =>
    app.candidates.filter((item) => item.topic.toLowerCase().includes(text.toLowerCase())));
  app.api.searches.mockResolvedValue([historicSearch]);
  app.api.search.mockResolvedValue(historicSearch);
  app.api.searchPreview.mockResolvedValue({saved: 2, chunks: 1});
  app.api.createSearch.mockResolvedValue({...historicSearch, id: 2, status: "queued"});
  app.api.deleteSearch.mockResolvedValue({ok: true});
  app.api.sync.mockResolvedValue(syncJob);
  app.watchJob.mockImplementation((_id: number, update: (job: Job) => void) => {
    update({...syncJob, status: "failed", error: "Synthetic sync error."});
    return () => {};
  });
  app.watchSearch.mockImplementation(() => () => {});
  app.api.researchContext.mockResolvedValue({
    probes: [], artifacts: [], priority_areas: [], not_useful: [], source: "fixture", prompt_preview: "",
  });
  app.api.createPriority.mockResolvedValue({id: 1, name: "Fixture priority", description: "", sort_order: 0});
  app.api.llmLogs.mockResolvedValue([{id: 1, kind: "extract", model: "fixture", input_preview: "Synthetic model log"}]);
  app.api.llmLog.mockResolvedValue({
    id: 1, kind: "extract", model: "fixture", input_text: "Synthetic log input", instructions_text: "Instructions",
    output_text: "Synthetic output", meta: {},
  });
});

afterEach(cleanup);

describe("release user workflows", () => {
  it("distinguishes queued AI search from a worker actively reading newsletters", async () => {
    app.connected = true;
    const initial: IdeaSearchDetail = {
      ...historicSearch, id: 2, status: "queued", phase: "", hits: [],
      chunks_total: 0, chunks_done: 0, chunks_failed: 0, hits_total: 0,
    };
    app.api.createSearch.mockResolvedValue(initial);
    let update!: (next: IdeaSearchDetail) => void;
    app.watchSearch.mockImplementation((_id: number, change: typeof update) => {
      update = change;
      return () => {};
    });
    const user = openApp("analyst");
    await user.click(await screen.findByRole("tab", { name: /^AI search/ }));
    await user.click(screen.getByRole("button", { name: "Use the example" }));
    const submit = screen.getByRole("button", { name: "Search emails" });
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    expect(await screen.findByRole("button", { name: "Queued…" })).toBeDisabled();
    expect(screen.getByText(/The worker will pick up this search automatically/)).toBeVisible();
    expect(screen.queryByText(/Reading newsletters/)).toBeNull();

    act(() => update({ ...initial, status: "running" }));
    expect(screen.getByText("Preparing the newsletters for the search.")).toBeVisible();
    act(() => update({ ...initial, status: "running", chunks_total: 3 }));
    expect(screen.getByText("Reading newsletters. Findings appear here as each batch finishes.")).toBeVisible();
    expect(screen.getAllByText(/Reading batch 1 of 3/)).toHaveLength(2);
    act(() => update({ ...historicSearch, id: 2 }));
    expect(await screen.findByRole("button", { name: "Search emails" })).toBeEnabled();
  });

  it("shows database-wide totals even when only one page of unprocessed candidates is loaded", async () => {
    app.api.stats.mockResolvedValue({
      date_from: "2026-07-01", date_to: "2026-12-05", emails: 111,
      candidates: 1182, deleted: 198, important: 62, shortlisted: 15, marked: 75, unprocessed: 909,
    });
    openApp();

    expect(await screen.findByText("Available newsletters: Jul 1, 2026 to Dec 5, 2026")).toBeInTheDocument();
    expect(screen.getByText("Shortlisted for probes:")).toHaveTextContent("Shortlisted for probes: 15");
    expect(screen.getByText("Marked important:")).toHaveTextContent("Marked important: 62");
    expect(screen.getByText("Total marked:")).toHaveTextContent("Total marked: 75");
    expect(screen.getByText("Unprocessed:")).toHaveTextContent("Unprocessed: 909");
    expect(screen.queryByRole("checkbox", {name: "Show unprocessed items only"})).not.toBeInTheDocument();
    expect(screen.getByText("Unprocessed queue", {exact: true})).toBeVisible();
    expect(await screen.findByRole("button", {name: "Load more candidates"})).toBeInTheDocument();
    expect(screen.getByText("Showing 50 of 51 unprocessed items")).toBeInTheDocument();
  });

  it("refreshes the overview when an external extraction adds unprocessed items", async () => {
    let updateQueue: (rows: Candidate[]) => void = () => {};
    let queueRows: Candidate[] = [];
    app.watchCandidates.mockImplementation((_categories: Category[], update: (rows: Candidate[]) => void) => {
      updateQueue = update;
      update(queueRows);
      return () => {};
    });
    const initial = { date_from: "2026-07-01", date_to: "2026-12-10", unprocessed: 0 };
    app.api.stats.mockResolvedValue({ ...initial, important: 427, shortlisted: 362, marked: 787 });
    app.readQueueOverview.mockResolvedValue(initial);
    openApp();

    expect(await screen.findByText("Available newsletters: Jul 1, 2026 to Dec 10, 2026")).toBeInTheDocument();
    expect(screen.getByText("Unprocessed:")).toHaveTextContent("Unprocessed: 0");
    app.readQueueOverview.mockResolvedValue({ ...initial, date_to: "2026-12-12", unprocessed: 33 });
    await waitFor(() => expect(app.readQueueOverview).toHaveBeenCalled());
    queueRows = [fixture(54, "2026-12-12")];
    act(() => updateQueue(queueRows));

    expect(await screen.findByText("Available newsletters: Jul 1, 2026 to Dec 12, 2026")).toBeInTheDocument();
    expect(screen.getByText("Unprocessed:")).toHaveTextContent("Unprocessed: 33");
    expect(screen.getByText("Total marked:")).toHaveTextContent("Total marked: 787");
  });

  it("numbers loaded queue items separately from database-wide marked totals", async () => {
    const marked = Array.from({ length: 55 }, (_, index) => fixture(index + 1, "2020-06-15", {
      important: true, shortlisted: index < 2, processed: true,
    }));
    const pending = Array.from({ length: 67 }, (_, index) => fixture(index + 56, "2020-06-15"));
    app.candidates = [...marked, ...pending];
    app.api.stats.mockResolvedValue({
      date_from: "2020-06-01", date_to: "2020-06-15", emails: 122,
      candidates: 122, deleted: 0, important: 55, shortlisted: 2, marked: 55, unprocessed: 67,
    });
    const user = openApp();
    const markedTab = await screen.findByRole("tab", { name: /^Review marked items/ });
    expect(markedTab).not.toHaveTextContent(/\d/);
    expect(await screen.findByText("Showing 50 of 67 unprocessed items")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Load more candidates" }));
    expect(screen.getByText("Showing 67 of 67 unprocessed items")).toBeVisible();
    expect(screen.getByText("Total marked:")).toHaveTextContent("Total marked: 55");
    expect(screen.queryByText(/Processed by you/)).toBeNull();
    expect(app.api.patchCandidate).not.toHaveBeenCalled();

    await user.click(markedTab);
    expect(await screen.findByText("Showing 50 of 55 marked items")).toBeVisible();
    app.readMarkedCategoryCounts.mockResolvedValueOnce({total: 55, counts: {"1": 55, "2": 0}});
    await user.click(screen.getByRole("button", {name: "Categories"}));
    expect(await screen.findByRole("checkbox", {name: /\(55\)$/})).toBeVisible();
    await user.click(screen.getByRole("button", {name: "Categories"}));
    await user.click(screen.getByRole("button", { name: "Load more marked items" }));
    expect(screen.getByText("Showing 55 of 55 marked items")).toBeVisible();
    expect(screen.getByText("Total marked:")).toHaveTextContent("Total marked: 55");
  });

  it("sorts and filters the full extracted queue before choosing its first page", async () => {
    app.candidates = Array.from({length: 55}, (_, index) => fixture(index + 1, "2020-06-15"));
    app.candidates.push(fixture(56, "2020-06-01", {topic: "Unique oldest candidate"}));
    const user = openApp();
    const sort = await screen.findByRole("combobox", {name: "Sort extracted items"});
    expect(sort).toHaveValue("newest");
    expect(await screen.findByText("Showing 50 of 56 unprocessed items")).toBeVisible();
    expect(screen.queryByRole("heading", {name: "Unique oldest candidate"})).toBeNull();
    await user.selectOptions(sort, "oldest");
    expect(screen.getAllByRole("article")[0]).toHaveTextContent("Unique oldest candidate");
    await user.selectOptions(sort, "newest");
    await user.type(screen.getByRole("searchbox", {name: "Keyword"}), "Unique oldest candidate");
    await user.click(screen.getByRole("button", {name: "Search keywords"}));
    expect(await screen.findByText("Showing 1 of 1 unprocessed items")).toBeVisible();
    expect(screen.getByRole("heading", {name: "Unique oldest candidate"})).toBeVisible();
    await user.click(screen.getByRole("button", {name: "Remove filter: Keyword: Unique oldest candidate"}));
    expect(screen.getByText("Showing 50 of 56 unprocessed items")).toBeVisible();
  });

  it("keeps normal browsing unprocessed and places sorting below keyword search", async () => {
    const user = openApp();
    const keyword = await screen.findByRole("searchbox", {name: "Keyword"});
    const sort = screen.getByRole("combobox", {name: "Sort extracted items"});
    expect(keyword.compareDocumentPosition(sort) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sort.compareDocumentPosition(await screen.findByRole("heading", {name: "Fixture candidate 1"})) &
      Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.type(keyword, "Fixture candidate 52");
    await user.click(screen.getByRole("button", {name: "Search keywords"}));
    expect(await screen.findByText("No candidates match the applied filters.")).toBeVisible();
    await user.click(screen.getByRole("button", {name: "Clear filters"}));
    expect(screen.queryByRole("heading", {name: "Fixture candidate 52"})).toBeNull();

    await user.type(keyword, "Fixture candidate 52");
    await user.click(screen.getByRole("checkbox", {name: "Search all candidates in the database"}));
    await user.click(screen.getByRole("button", {name: "Search keywords"}));
    expect(await screen.findByRole("heading", {name: "Fixture candidate 52"})).toBeVisible();
  });

  it("sorts and filters all marked records before rendering a page", async () => {
    app.candidates = Array.from({length: 52}, (_, index) => fixture(index + 1, "2020-06-15", {
      important: true, processed: true, marked_at: "2020-06-15T00:00:00Z",
    }));
    app.candidates.push(fixture(53, "2020-06-01", {
      topic: "Only archived matching candidate", important: true, processed: true,
      marked_at: "2020-06-01T00:00:00Z", category_id: 2, category_name: "Archive",
    }));
    app.api.stats.mockResolvedValue({marked: 53});
    const user = openApp();
    await user.click(await screen.findByRole("tab", {name: /^Review marked items/}));
    expect(await screen.findByText("Showing 50 of 53 marked items")).toBeVisible();
    const markedKeyword = screen.getByRole("searchbox", {name: "Marked-item keyword"});
    const markedSort = screen.getByRole("combobox", {name: "Sort marked items"});
    expect(markedKeyword.compareDocumentPosition(markedSort) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(markedSort.compareDocumentPosition(screen.getAllByRole("article")[0]) &
      Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("heading", {name: "Only archived matching candidate"})).toBeNull();
    await user.selectOptions(screen.getByRole("combobox", {name: "Sort marked items"}), "marked-oldest");
    expect(screen.getAllByRole("article")[0]).toHaveTextContent("Only archived matching candidate");
    await user.selectOptions(screen.getByRole("combobox", {name: "Sort marked items"}), "newsletter-newest");
    await user.type(screen.getByRole("searchbox", {name: "Marked-item keyword"}), "Only archived matching candidate");
    await user.click(screen.getByRole("button", {name: "Search marked-item keywords"}));
    expect(screen.getByText("Showing 1 of 1 matching marked items")).toBeVisible();
  });

  it("gates navigation until both sign-in steps succeed, and locks again on sign-out", async () => {
    const user = openApp("locked");
    expect(screen.queryByRole("tablist")).toBeNull();
    await user.click(screen.getByRole("button", {name: "Continue with Google"}));
    const token = await screen.findByLabelText("Role token");
    await user.type(token, "invalid");
    await user.click(screen.getByRole("button", {name: "Unlock role"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("role token is invalid");
    expect(screen.queryByRole("tablist")).toBeNull();
    await user.clear(token);
    await user.type(token, "valid-viewer");
    await user.click(screen.getByRole("button", {name: "Unlock role"}));
    await screen.findByRole("tablist");
    expect(screen.queryByRole("tab", {name: /^Admin/})).toBeNull();
    await user.click(screen.getByRole("button", {name: "Sign out"}));
    await screen.findByRole("button", {name: "Continue with Google"});
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("retains prior results while dates are drafts and finds older candidates on Search", async () => {
    const user = openApp();
    await screen.findByRole("heading", {name: "Fixture candidate 1"});
    expect(screen.queryByRole("heading", {name: "Fixture candidate 51"})).toBeNull();
    fireEvent.change(screen.getByLabelText("From", {exact: true}), {target: {value: "2020-05-01"}});
    fireEvent.change(screen.getByLabelText("To", {exact: true}), {target: {value: "2020-06-01"}});
    expect(screen.getByRole("heading", {name: "Fixture candidate 1"})).toBeVisible();
    expect(screen.getByText("Click Search to apply the date range.")).toBeVisible();
    await user.click(screen.getByRole("button", {name: "Search with review filters"}));
    expect(await screen.findByRole("heading", {name: "Fixture candidate 51"})).toBeVisible();
    expect(screen.queryByRole("heading", {name: "Fixture candidate 1"})).toBeNull();
    await user.click(screen.getByRole("button", {name: "Clear"}));
    await screen.findByRole("heading", {name: "Fixture candidate 1"});
    expect(screen.getByLabelText("From", {exact: true})).toHaveValue("");
  });

  it("explains reversed dates without replacing results or submitting an invalid range", async () => {
    openApp();
    await screen.findByRole("heading", {name: "Fixture candidate 1"});
    fireEvent.change(screen.getByLabelText("From", {exact: true}), {target: {value: "2020-06-15"}});
    fireEvent.change(screen.getByLabelText("To", {exact: true}), {target: {value: "2020-06-01"}});
    expect(screen.getByRole("alert")).toHaveTextContent("End date cannot be before the start date.");
    expect(screen.getByRole("button", {name: "Search with review filters"})).toBeDisabled();
    expect(screen.getByRole("heading", {name: "Fixture candidate 1"})).toBeVisible();
  });

  it("searches the database only after submission and resets the result list on Clear", async () => {
    const user = openApp();
    await screen.findByRole("heading", {name: "Fixture candidate 1"});
    await user.click(screen.getByRole("checkbox", {name: "Search all candidates in the database"}));
    await user.type(screen.getByRole("searchbox", {name: "Keyword"}), "Fixture candidate 51");
    expect(app.searchDatabase).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", {name: "Search keywords"}));
    await screen.findByText("Showing 1 match across the database.");
    expect(screen.getByRole("heading", {name: "Fixture candidate 51"})).toBeVisible();
    fireEvent.change(screen.getByLabelText("From", {exact: true}), {target: {value: "2020-06-15"}});
    await user.click(screen.getByRole("button", {name: "Search with review filters"}));
    await screen.findByRole("heading", {name: "Fixture candidate 1"});
    expect(screen.queryByRole("heading", {name: "Fixture candidate 51"})).toBeNull();
    expect(screen.getByRole("checkbox", {name: "Search all candidates in the database"})).not.toBeChecked();
    await user.click(screen.getByRole("button", {name: "Clear"}));
    expect(screen.getByLabelText("From", {exact: true})).toHaveValue("");
    expect(screen.queryByText("Showing 1 match across the database.")).toBeNull();
  });

  it("applies several checked categories together and clears them in one action", async () => {
    app.candidates[2] = {...app.candidates[2], category_id: null, category_name: ""};
    const user = openApp();
    await screen.findByRole("heading", {name: "Fixture candidate 3"});
    await user.click(screen.getByRole("button", {name: "Categories"}));
    await user.click(screen.getByRole("checkbox", {name: "All categories"}));
    await user.click(screen.getByRole("checkbox", {name: /^Agent evaluation/}));
    await user.click(screen.getByRole("checkbox", {name: /^Archive/}));
    expect(screen.getByRole("heading", {name: "Fixture candidate 3"})).toBeVisible();
    await user.click(screen.getByRole("button", {name: "Search with review filters"}));
    expect(screen.getByRole("heading", {name: "Fixture candidate 1"})).toBeVisible();
    expect(screen.getByRole("heading", {name: "Fixture candidate 2"})).toBeVisible();
    expect(screen.queryByRole("heading", {name: "Fixture candidate 3"})).toBeNull();
    await user.click(screen.getByRole("button", {name: "Clear"}));
    expect(screen.getByRole("heading", {name: "Fixture candidate 3"})).toBeVisible();
  });

  it("loads older marked candidates independently and applies marked filters and keywords on submission", async () => {
    const user = openApp();
    await user.click(await screen.findByRole("tab", {name: /^Review marked items/}));
    await screen.findByRole("heading", {name: "Fixture candidate 52"});
    await user.click(screen.getByRole("button", {name: "Important only"}));
    expect(screen.getByRole("heading", {name: "Fixture candidate 53"})).toBeVisible();
    await user.click(screen.getByRole("button", {name: "Search with marked-item filters"}));
    expect(screen.queryByRole("heading", {name: "Fixture candidate 53"})).toBeNull();
    await user.click(screen.getByRole("button", {name: "Clear filters"}));
    const query = screen.getByRole("searchbox", {name: "Marked-item keyword"});
    await user.type(query, "Fixture candidate 53");
    expect(screen.getByRole("heading", {name: "Fixture candidate 52"})).toBeVisible();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("heading", {name: "Fixture candidate 53"})).toBeVisible();
    expect(screen.queryByRole("heading", {name: "Fixture candidate 52"})).toBeNull();
  });

  it("lets viewers open newsletters and close them with Escape", async () => {
    const user = openApp();
    const opener = await screen.findByRole("button", {name: "Fixture newsletter 1"});
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", {name: "Newsletter"});
    expect(dialog).toHaveTextContent("Synthetic newsletter body.");
    expect(within(dialog).getByRole("button", {name: "Close"})).toHaveFocus();
    expect(screen.queryByRole("button", {name: "Mark Important"})).toBeNull();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", {name: "Newsletter"})).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("keeps a closed newsletter closed when its response arrives late", async () => {
    let complete!: (email: EmailDetail) => void;
    app.api.email.mockReturnValueOnce(new Promise<EmailDetail>((resolve) => { complete = resolve; }));
    const user = openApp();
    await user.click(await screen.findByRole("button", {name: "Fixture newsletter 1"}));
    await user.click(within(await screen.findByRole("dialog", {name: "Newsletter"})).getByRole("button", {name: "Close"}));
    await act(async () => complete(newsletter));
    expect(screen.queryByRole("dialog", {name: "Newsletter"})).toBeNull();
  });

  it("lets an analyst save a comment after the marked candidate leaves the unprocessed queue", async () => {
    const user = openApp("analyst");
    const heading = await screen.findByRole("heading", {name: "Fixture candidate 1"});
    await user.click(within(heading.closest("article")!).getByRole("button", {name: "Mark Important"}));
    await user.type(await screen.findByLabelText("Your comment"), "Worth testing");
    await user.click(screen.getByRole("button", {name: "Save comment"}));
    await waitFor(() => expect(app.api.patchCandidate).toHaveBeenCalledWith(1, {notes: "Worth testing"}));
    await user.click(screen.getByRole("tab", {name: /^Review marked items/}));
    expect(await screen.findByText("Worth testing")).toBeVisible();
  });

  it.each([
    ["Mark Important", "1", {important: true, category_id: 1}],
    ["Shortlist for Probe", "__uncategorised__", {shortlisted: true, clear_category: true}],
  ])("requires an explicit category choice before %s", async (label, value, expected) => {
    app.candidates[0] = fixture(1, "2020-06-15", {category_id: null, category_name: ""});
    const user = openApp("analyst");
    const heading = await screen.findByRole("heading", {name: "Fixture candidate 1"});
    await user.click(within(heading.closest("article")!).getByRole("button", {name: label}));
    const form = screen.getByRole("form", {name: "Choose a category before marking"});
    const save = within(form).getByRole("button", {name: "Save mark"});
    expect(save).toBeDisabled();
    expect(app.api.patchCandidate).not.toHaveBeenCalled();
    await user.selectOptions(within(form).getByRole("combobox", {name: "Category for this mark"}), value);
    await user.click(save);
    await waitFor(() => expect(app.api.patchCandidate).toHaveBeenCalledWith(1, expected));
    expect(await screen.findByLabelText("Your comment")).toBeVisible();
  });

  it("lets an admin find uncategorised marked items beyond the first page", async () => {
    app.candidates = Array.from({length: 51}, (_, index) => fixture(index + 1, "2020-06-15", {
      important: true, processed: true, marked_at: index === 50 ? "2020-05-01T00:00:00Z" : "2020-06-01T00:00:00Z",
      ...(index === 50 ? {category_id: null, category_name: ""} : {}),
    }));
    const user = openApp("admin");
    await user.click(await screen.findByRole("tab", {name: /^Review marked items/}));
    await screen.findByRole("heading", {name: "Fixture candidate 1"});
    expect(screen.queryByRole("heading", {name: "Fixture candidate 51"})).toBeNull();
    await user.click(screen.getByRole("button", {name: "Review Uncategorised"}));
    const item = await screen.findByRole("heading", {name: "Fixture candidate 51"});
    await user.selectOptions(within(item.closest("article")!).getByRole("combobox", {name: "Category"}), "1");
    await waitFor(() => expect(app.api.patchCandidate).toHaveBeenCalledWith(51, {category_id: 1}));
    expect(await screen.findByText("No uncategorised marked items to review.")).toBeVisible();
  });

  it("requires confirmation before hiding a deleted item", async () => {
    const user = openApp("analyst");
    const heading = await screen.findByRole("heading", {name: "Fixture candidate 1"});
    const button = within(heading.closest("article")!).getByRole("button", {name: "Delete"});
    await user.click(button);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", {name: "Cancel"}));
    expect(app.api.patchCandidate).not.toHaveBeenCalled();
    await user.click(button);
    await user.click(within(screen.getByRole("dialog")).getByRole("button", {name: "Delete"}));
    await waitFor(() => expect(screen.queryByRole("heading", {name: "Fixture candidate 1"})).toBeNull());
  });

  it("explains the disconnected worker and still lets users open saved AI results", async () => {
    const user = openApp("analyst");
    expect(await screen.findByRole("button", {name: "Sync inbox now"})).toBeDisabled();
    await user.click(screen.getByRole("tab", {name: /^AI search/}));
    await user.type(screen.getByRole("textbox", {name: "Your question"}), "What was measured?");
    expect(screen.getByRole("button", {name: "Search emails"})).toBeDisabled();
    expect(screen.getByText(/AI search is unavailable until/)).toBeVisible();
    await user.click(await screen.findByText("View my past searches"));
    screen.getByRole("button", {name: historicSearch.question}).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("heading", {name: "Fixture search finding"})).toBeVisible();
    await user.click(screen.getByRole("button", {name: "Remove this search from history"}));
    await waitFor(() => expect(screen.queryByRole("cell", {name: historicSearch.question})).toBeNull());
  });

  it("restores the applied inbox dates, categories and keyword after refresh", async () => {
    const user = openApp();
    const from = await screen.findByLabelText("From", {exact: true});
    fireEvent.change(from, {target: {value: "2020-06-01"}});
    fireEvent.change(screen.getByLabelText("To", {exact: true}), {target: {value: "2020-06-10"}});
    await user.click(screen.getByRole("button", {name: "Categories"}));
    await user.click(await screen.findByRole("checkbox", {name: /^Archive/}));
    await user.click(screen.getByRole("button", {name: "Search with review filters"}));
    const keyword = screen.getByRole("searchbox", {name: "Keyword"});
    await user.type(keyword, "Fixture candidate 51");
    await user.click(screen.getByRole("button", {name: "Search keywords"}));
    expect(await screen.findByRole("heading", {name: "Fixture candidate 51"})).toBeVisible();

    fireEvent.change(from, {target: {value: "2020-06-08"}});
    cleanup();
    openApp();
    expect(await screen.findByLabelText("From", {exact: true})).toHaveValue("2020-06-01");
    expect(screen.getByLabelText("To", {exact: true})).toHaveValue("2020-06-10");
    expect(screen.getByRole("searchbox", {name: "Keyword"})).toHaveValue("Fixture candidate 51");
    expect(screen.getByRole("button", {name: /Remove filter: Categories:/})).toBeVisible();
    expect(await screen.findByRole("heading", {name: "Fixture candidate 51"})).toBeVisible();
  });

  it("restores an explicitly applied database-wide keyword without enqueueing an AI search", async () => {
    const user = openApp();
    await user.type(await screen.findByRole("searchbox", {name: "Keyword"}), "Fixture candidate 52");
    await user.click(screen.getByRole("checkbox", {name: "Search all candidates in the database"}));
    await user.click(screen.getByRole("button", {name: "Search keywords"}));
    expect(await screen.findByRole("heading", {name: "Fixture candidate 52"})).toBeVisible();

    cleanup();
    openApp();
    expect(await screen.findByRole("heading", {name: "Fixture candidate 52"})).toBeVisible();
    expect(screen.getByRole("checkbox", {name: "Search all candidates in the database"})).toBeChecked();
    expect(app.searchDatabase).toHaveBeenCalledTimes(1);
    expect(app.api.createSearch).not.toHaveBeenCalled();
  });

  it("preserves applied marked filters on tab switches and refresh", async () => {
    const user = openApp();
    const openMarked = async () => user.click(await screen.findByRole("tab", {name: /^Review marked items/}));
    await openMarked();
    await user.click(screen.getByRole("button", {name: "Shortlisted only"}));
    await user.click(screen.getByRole("button", {name: "Categories"}));
    await user.click(await screen.findByRole("checkbox", {name: /^Archive/}));
    await user.click(screen.getByRole("button", {name: "Search with marked-item filters"}));
    const keyword = screen.getByRole("searchbox", {name: "Marked-item keyword"});
    await user.type(keyword, "Fixture candidate 53");
    await user.click(screen.getByRole("button", {name: "Search marked-item keywords"}));
    await user.click(screen.getByRole("tab", {name: /^Important items extracted/}));
    await openMarked();
    expect(screen.getByRole("button", {name: "Shortlisted only"})).toHaveAttribute("aria-pressed", "true");
    expect(await screen.findByRole("heading", {name: "Fixture candidate 53"})).toBeVisible();

    cleanup();
    openApp();
    await openMarked();
    expect(screen.getByRole("searchbox", {name: "Marked-item keyword"})).toHaveValue("Fixture candidate 53");
    expect(screen.getByRole("button", {name: "Shortlisted only"})).toHaveAttribute("aria-pressed", "true");
    await user.click(screen.getByRole("button", {name: /Categories/}));
    expect(await screen.findByRole("checkbox", {name: /^Archive/})).not.toBeChecked();
    expect(await screen.findByRole("heading", {name: "Fixture candidate 53"})).toBeVisible();
  });

  it("restores AI date and finding filters using a saved search without submitting", async () => {
    const user = openApp();
    const openAi = async () => user.click(await screen.findByRole("tab", {name: /^AI search/}));
    const openSaved = async () => {
      await user.click(await screen.findByText("View my past searches"));
      await user.click(screen.getByRole("button", {name: historicSearch.question}));
      return screen.findByPlaceholderText("Search within findings…");
    };
    await openAi();
    await waitFor(() => expect(screen.getByLabelText("To", {exact: true})).toHaveValue("2020-06-15"));
    fireEvent.change(screen.getByLabelText("From", {exact: true}), {target: {value: "2020-06-05"}});
    fireEvent.change(screen.getByLabelText("To", {exact: true}), {target: {value: "2020-06-12"}});
    const keyword = await openSaved();
    await user.type(keyword, "Fixture search finding");
    await user.click(screen.getByRole("button", {name: /Direct answers/}));
    await user.click(screen.getByRole("button", {name: "Categories"}));
    await user.click(screen.getByRole("checkbox", {name: "Archive"}));
    await user.click(screen.getByRole("tab", {name: /^Important items extracted/}));
    await openAi();
    expect(screen.getByLabelText("From", {exact: true})).toHaveValue("2020-06-05");
    expect(await openSaved()).toHaveValue("Fixture search finding");

    cleanup();
    openApp();
    await openAi();
    expect(screen.getByLabelText("To", {exact: true})).toHaveValue("2020-06-12");
    expect(await openSaved()).toHaveValue("Fixture search finding");
    expect(screen.getByRole("button", {name: /Direct answers/})).toHaveClass("on");
    await user.click(screen.getByRole("button", {name: /Categories/}));
    expect(screen.getByRole("checkbox", {name: "Archive"})).not.toBeChecked();
    expect(app.api.createSearch).not.toHaveBeenCalled();
  });

  it("remembers separate sort preferences after tab switches and a fresh mount", async () => {
    const user = openApp();
    async function showSavedSearch() {
      await user.click(screen.getByRole("tab", {name: /^AI search/}));
      await user.click(await screen.findByText("View my past searches"));
      await user.click(screen.getByRole("button", {name: historicSearch.question}));
      return screen.findByRole("combobox", {name: "Sort AI search findings"});
    }
    const review = await screen.findByRole("combobox", {name: "Sort extracted items"});
    expect(review).toHaveValue("newest");
    await user.selectOptions(review, "oldest");
    await user.click(screen.getByRole("tab", {name: /^Review marked items/}));
    const marked = screen.getByRole("combobox", {name: "Sort marked items"});
    expect(marked).toHaveValue("marked-newest");
    await user.selectOptions(marked, "newsletter-oldest");
    const search = await showSavedSearch();
    expect(search).toHaveValue("newest");
    await user.selectOptions(search, "direct");

    await user.click(screen.getByRole("tab", {name: /^Review marked items/}));
    expect(screen.getByRole("combobox", {name: "Sort marked items"})).toHaveValue("newsletter-oldest");
    expect(await showSavedSearch()).toHaveValue("direct");

    cleanup();
    openApp();
    expect(await screen.findByRole("combobox", {name: "Sort extracted items"})).toHaveValue("oldest");
    await user.click(screen.getByRole("tab", {name: /^Review marked items/}));
    expect(screen.getByRole("combobox", {name: "Sort marked items"})).toHaveValue("newsletter-oldest");
    expect(await showSavedSearch()).toHaveValue("direct");
    expect(app.api.createSearch).not.toHaveBeenCalled();
  });

  it("sorts and filters all saved AI findings before paging and shows coverage", async () => {
    const finding = historicSearch.hits[0];
    app.api.search.mockResolvedValue({
      ...historicSearch, emails_total: 3, emails_read: 2, chunks_total: 2, chunks_failed: 1,
      source_date_from: "2020-06-01", source_date_to: "2020-06-15", hits_total: 52,
      hits: [
        ...Array.from({length: 51}, (_, index) => ({...finding, id: index + 1, title: `Recent finding ${index + 1}`})),
        {...finding, id: 52, title: "Unique oldest source", date_iso: "2020-06-01", email_date: "2020-06-01", relevance: "related"},
      ],
    });
    const user = openApp();
    await user.click(await screen.findByRole("tab", {name: /^AI search/}));
    await user.click(await screen.findByText("View my past searches"));
    await user.click(screen.getByRole("button", {name: historicSearch.question}));
    expect(await screen.findByText("Showing 50 of 52 findings")).toBeVisible();
    expect(screen.getByText("Newsletters read: 2 of 3")).toBeVisible();
    expect(screen.getByText("Source dates: 2020-06-01 to 2020-06-15")).toBeVisible();
    expect(screen.getByText("1 failed batch")).toBeVisible();
    expect(screen.queryByRole("heading", {name: "Unique oldest source"})).toBeNull();
    const sort = screen.getByRole("combobox", {name: "Sort AI search findings"});
    expect(screen.getByPlaceholderText("Search within findings…").compareDocumentPosition(sort) &
      Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(sort.compareDocumentPosition(screen.getAllByRole("article")[0]) &
      Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.selectOptions(sort, "oldest");
    expect(screen.getAllByRole("article")[0]).toHaveTextContent("Unique oldest source");
    await user.selectOptions(sort, "newest");
    await user.type(screen.getByPlaceholderText("Search within findings…"), "Unique oldest source");
    expect(screen.getByText("Showing 1 of 1 findings")).toBeVisible();
    expect(screen.getByRole("heading", {name: "Unique oldest source"})).toBeVisible();
  });

  it("fills the example and explains why an empty Firebase inbox cannot be searched", async () => {
    app.api.stats.mockResolvedValue({date_from: null, date_to: null, emails: 0});
    const user = openApp();
    await user.click(await screen.findByRole("tab", {name: /^AI search/}));
    await user.click(screen.getByRole("button", {name: "Use the example"}));
    expect(screen.getByRole("textbox", {name: "Your question"})).not.toHaveValue("");
    const submit = screen.getByRole("button", {name: "Search emails"});
    expect(submit).toBeDisabled();
    expect(submit).toHaveAccessibleDescription(/AI search is unavailable.*No dated newsletters/);
    expect(app.api.createSearch).not.toHaveBeenCalled();
  });

  it("submits AI search with the displayed dates and shows the completed findings", async () => {
    app.connected = true;
    let finish!: (result: IdeaSearchDetail) => void;
    app.watchSearch.mockImplementation((_id, update) => {
      finish = update;
      return () => {};
    });
    const user = openApp();
    await user.click(await screen.findByRole("tab", {name: /^AI search/}));
    const submit = screen.getByRole("button", {name: "Search emails"});
    expect(submit).toBeDisabled();
    await user.type(screen.getByRole("textbox", {name: "Your question"}), "Which dataset is mentioned?");
    await waitFor(() => expect(submit).toBeEnabled());
    await user.click(submit);
    expect(app.api.createSearch).toHaveBeenCalledWith({
      question: "Which dataset is mentioned?", date_from: "2020-06-02", date_to: "2020-06-15",
    });
    expect(await screen.findByRole("button", {name: "Queued…"})).toBeDisabled();
    await act(async () => finish({...historicSearch, id: 2, question: "Which dataset is mentioned?"}));
    expect(await screen.findByRole("heading", {name: "Fixture search finding"})).toBeVisible();
  });

  it("shows a worker failure and lets an analyst dismiss it and retry", async () => {
    app.connected = true;
    const user = openApp("analyst");
    const sync = await screen.findByRole("button", {name: "Sync inbox now"});
    await waitFor(() => expect(sync).toBeEnabled());
    await user.click(sync);
    expect(await screen.findByText("Synthetic sync error.")).toBeVisible();
    await user.click(screen.getByRole("button", {name: "Dismiss"}));
    expect(screen.queryByText("Synthetic sync error.")).toBeNull();
    expect(sync).toBeEnabled();
    await user.click(sync);
    await waitFor(() => expect(app.api.sync).toHaveBeenCalledTimes(2));
  });

  it("shows only the UTC date and time of the last successful inbox pull", async () => {
    app.api.settings.mockResolvedValue({
      inbox_configured: true,
      allowed_from: [],
      last_successful_sync: "2026-12-05T20:14:00+00:00",
    });
    openApp("analyst");
    const sync = await screen.findByRole("button", {name: "Sync inbox now"});
    const receipt = await within(sync.parentElement!).findByText(/Last successful sync/);
    const timestamps = receipt.querySelectorAll("time");
    expect(timestamps).toHaveLength(1);
    const [utc] = timestamps;
    expect(utc).toHaveTextContent(/0?5.Dec.2026.*8:14.*pm UTC/i);
    expect(utc).toHaveAttribute("datetime", "2026-12-05T20:14:00+00:00");
  });

  it("distinguishes a queued sync from a completed check with no new mail", async () => {
    app.connected = true;
    let sendJob!: (job: Job) => void;
    app.watchJob.mockImplementation((_id: number, update: (job: Job) => void) => {
      sendJob = update;
      return () => {};
    });
    const user = openApp("analyst");
    const sync = await screen.findByRole("button", {name: "Sync inbox now"});
    await waitFor(() => expect(sync).toBeEnabled());
    await user.click(sync);
    expect(await screen.findByRole("heading", {name: "Inbox sync queued"})).toBeVisible();
    expect(screen.getByText(/Waiting for the worker to check the inbox/)).toBeVisible();
    expect(sync).toBeDisabled();

    await act(async () => sendJob({
      ...syncJob, status: "done", progress: {phase: "done", listed: 0, new_emails: 0},
    }));
    expect(await screen.findByRole("heading", {name: "Sync complete"})).toBeVisible();
    expect(screen.getByText(/No new emails found/)).toBeVisible();
  });

  it("adds a category in Marked and exposes it as a checkbox on both other tabs", async () => {
    const user = openApp("admin");
    await user.click(await screen.findByRole("tab", {name: /^Review marked items/}));
    await user.click(screen.getByRole("button", {name: "Categories"}));
    await user.type(screen.getByRole("textbox", {name: "New category name"}), "Fixture category");
    await user.click(screen.getByRole("button", {name: "Add"}));
    expect(await screen.findByRole("checkbox", {name: /^Fixture category/})).toBeChecked();
    for (const name of [/^Important items extracted/, /^AI search/]) {
      await user.click(screen.getByRole("tab", {name}));
      await user.click(screen.getByRole("button", {name: "Categories"}));
      expect(screen.getByRole("checkbox", {name: /^Fixture category/})).toBeChecked();
    }
  });

  it("lets admins edit priorities, inspect logs, and see why probe ingest cannot submit", async () => {
    const user = openApp("admin");
    await user.click(await screen.findByRole("tab", {name: /^Admin/}));
    await user.type(await screen.findByRole("textbox", {name: "New priority name"}), "Fixture priority");
    await user.click(screen.getByRole("button", {name: "Add area"}));
    expect(await screen.findByText("Priority added.")).toBeVisible();
    await user.click(screen.getByRole("button", {name: /Previous Genie probes/}));
    await user.type(screen.getByRole("textbox", {name: "Probe description text"}), "Synthetic probe");
    expect(screen.getByText(/AI summaries are unavailable/)).toBeVisible();
    expect(screen.getByRole("button", {name: "Submit"})).toBeDisabled();
    await user.click(screen.getByRole("button", {name: /LLM call logs/i}));
    await user.click(await screen.findByRole("button", {name: /Synthetic model log/}));
    expect(await screen.findByText("Synthetic log input", {exact: true})).toBeVisible();
  });

  it("lets an admin assign, edit, and revoke a role by Google email", async () => {
    const user = openApp("admin");
    await user.click(await screen.findByRole("tab", {name: /^Admin/}));
    await user.click(await screen.findByRole("button", {name: "User access"}));
    await screen.findByText("No email assignments yet.");
    await user.type(screen.getByRole("textbox", {name: "Google account email"}), "Scout@Example.test");
    await user.selectOptions(screen.getByRole("combobox", {name: "App role"}), "analyst");
    await user.click(screen.getByRole("button", {name: "Save role"}));
    expect(await screen.findByText("Role saved for scout@example.test.")).toBeVisible();
    await user.click(screen.getByRole("button", {name: "Edit role for scout@example.test"}));
    expect(screen.getByRole("combobox", {name: "App role"})).toHaveValue("analyst");
    await user.selectOptions(screen.getByRole("combobox", {name: "App role"}), "revoked");
    await user.click(screen.getByRole("button", {name: "Save role"}));
    expect(await screen.findByText("Access removed for scout@example.test.")).toBeVisible();
  });
});
