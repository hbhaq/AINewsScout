import {
  and, collection, deleteDoc, doc, documentId, getCountFromServer, getDoc, getDocFromServer, getDocs, getDocsFromServer, limit, onSnapshot, or, orderBy,
  query, runTransaction, serverTimestamp, setDoc, startAfter, Timestamp, updateDoc, where,
  type DocumentData, type FirestoreError, type QueryConstraint, type QueryDocumentSnapshot,
} from "firebase/firestore";
import type {
  api, Candidate, Category, EmailDetail, IdeaSearch, IdeaSearchDetail, Job, LlmLogDetail, ResearchContext,
  ResearchItem, ResearchNotUseful, ResearchPriority, SearchHit, SettingsStatus, Stats,
} from "./api";
import { firebaseAuthStatus, firebaseClient, googleSession, unlockFirebaseRole } from "./firebaseClient";
import { matchesKeyword, UNCATEGORISED } from "./filters";
import { researchContextMarkdown } from "./researchContext";

export const candidatePageSize = 50;
const historyLimit = 50;
const absentWorker = "Processing is unavailable until a worker is connected to this Firebase project.";
const emptySettings: SettingsStatus & { worker_available: boolean } = {
  worker_available: false,
  inbox_configured: false, inbox_enabled: false, inbox_email: null, inbox_host: "", inbox_folder: "",
  allowed_from: [], sync_hour: 6, openai_configured: false, openai_model: "", openai_reasoning_effort: "",
};

function ref(path: string) {
  return doc(firebaseClient().db, path);
}

function list(path: string, ...constraints: QueryConstraint[]) {
  return query(collection(firebaseClient().db, path), ...constraints);
}

async function read<T>(path: string): Promise<T> {
  const row = await getDoc(ref(path));
  if (!row.exists()) throw new Error("Record not found.");
  return row.data() as T;
}

async function rows<T>(path: string, ...constraints: QueryConstraint[]) {
  return (await getDocs(list(path, ...constraints))).docs.map((row) => row.data() as T);
}

function count(path: string, ...constraints: QueryConstraint[]) {
  return getCountFromServer(list(path, ...constraints)).then((result) => result.data().count);
}

function newId() {
  const [high, low] = crypto.getRandomValues(new Uint32Array(2));
  return 1 + (high & 0xfffff) * 2 ** 32 + low;
}

function candidate(row: DocumentData, categories: Category[]): Candidate {
  return {
    ...row,
    marked_at: row.marked_at instanceof Timestamp ? row.marked_at.toDate().toISOString() : row.marked_at ?? "",
    category_name: categories.find((category) => category.id === row.category_id)?.name ?? "",
  } as Candidate;
}

function candidateQuery(size: number, cursor?: QueryDocumentSnapshot, filters: QueryConstraint[] = []) {
  const sort = [orderBy("tag_rank"), orderBy("date_iso", "desc"), orderBy("topic")];
  return list("candidates", ...filters, ...sort, ...(cursor ? [startAfter(cursor)] : []), limit(size));
}

export async function searchDatabaseCandidates(
  keyword: string,
  categories: Category[],
  signal: AbortSignal,
): Promise<Candidate[]> {
  const matches: Candidate[] = [];
  let cursor: QueryDocumentSnapshot | undefined;
  do {
    signal.throwIfAborted();
    const page = await getDocsFromServer(list("candidates", orderBy(documentId()),
      ...(cursor ? [startAfter(cursor)] : []), limit(candidatePageSize)));
    signal.throwIfAborted();
    for (const row of page.docs) {
      const item = candidate(row.data(), categories);
      if (!item.deleted && matchesKeyword(item, keyword)) matches.push(item);
    }
    if (page.size < candidatePageSize) break;
    cursor = page.docs.at(-1);
  } while (cursor);
  return matches;
}

function markedCandidateFilter(categoryId?: number) {
  const category = categoryId === undefined ? [] : [where("category_id", "==", categoryId)];
  return and(
    where("deleted", "==", false),
    or(where("important", "==", true), where("shortlisted", "==", true)),
    ...category,
  );
}

async function countMarked(categoryId?: number) {
  const candidates = query(collection(firebaseClient().db, "candidates"), markedCandidateFilter(categoryId));
  return (await getCountFromServer(candidates)).data().count;
}

export async function readMarkedCategoryCounts(categories: Category[]) {
  const [total, ...counts] = await Promise.all([
    countMarked(),
    ...categories.map(({ id }) => countMarked(id)),
  ]);
  const assigned = counts.reduce((sum, value) => sum + value, 0);
  if (assigned > total) throw new Error("Marks changed while loading category counts. Reopen Categories to refresh.");
  return {
    total,
    counts: {
      ...Object.fromEntries(categories.map(({ id }, index) => [String(id), counts[index]])),
      [UNCATEGORISED]: total - assigned,
    },
  };
}

export type CandidateScope = "review" | "marked" | "uncategorised-marked" | { from: string; to: string; unprocessedOnly: boolean };

export function watchCandidates(
  categories: Category[],
  update: (rows: Candidate[]) => void,
  onError: (error: Error) => void,
  scope: CandidateScope = "review",
) {
  const dated = typeof scope === "object" && (!!scope.from || !!scope.to);
  const unprocessed = typeof scope === "object" && scope.unprocessedOnly
    ? [where("processed", "==", false)]
    : [];
  const scopedQuery = scope === "marked" || scope === "uncategorised-marked"
    ? query(
        collection(firebaseClient().db, "candidates"),
        scope === "uncategorised-marked"
          ? and(markedCandidateFilter(), where("category_id", "==", null))
          : markedCandidateFilter(),
      )
    : dated
      ? list(
          "candidates",
          ...unprocessed,
          scope.from ? where("date_iso", ">=", scope.from) : where("date_iso", ">", ""),
          ...(scope.to ? [where("date_iso", "<=", scope.to)] : []),
        )
      : list("candidates", ...unprocessed);
  return onSnapshot(scopedQuery, (snapshot) => {
    update(snapshot.docs.map((row) => candidate(row.data({ serverTimestamps: "estimate" }), categories)));
  }, onError);
}

function sortCategories(groups: Category[]) {
  return groups.sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name));
}

async function categories() {
  return sortCategories(await rows<Category>("categories", orderBy("sort_order")));
}

export function watchCategories(update: (groups: Category[]) => void, onError: (error: Error) => void) {
  return onSnapshot(list("categories", orderBy("sort_order")), (snapshot) => {
    update(sortCategories(snapshot.docs.map((row) => row.data() as Category)));
  }, onError);
}

export async function readCandidateCategoryIds(ids: string[]): Promise<Map<number, number | null>> {
  const groups = [];
  for (let index = 0; index < ids.length; index += 30) {
    groups.push(getDocs(list("candidates", where(documentId(), "in", ids.slice(index, index + 30)))));
  }
  const categoryIds = new Map<number, number | null>(ids.map((id) => [Number(id), null]));
  for (const snapshot of await Promise.all(groups)) {
    for (const row of snapshot.docs) categoryIds.set(Number(row.id), row.get("category_id") ?? null);
  }
  return categoryIds;
}

export async function readQueueOverview(): Promise<Pick<Stats, "unprocessed" | "date_from" | "date_to">> {
  const datedEmails = (direction: "asc" | "desc") =>
    getDocsFromServer(list("emails", where("date_iso", ">", ""), orderBy("date_iso", direction), limit(1)));
  const [unprocessed, first, last] = await Promise.all([
    count("candidates", where("processed", "==", false), where("deleted", "==", false)),
    datedEmails("asc"),
    datedEmails("desc"),
  ]);
  return { unprocessed, date_from: first.docs[0]?.data().date_iso ?? null, date_to: last.docs[0]?.data().date_iso ?? null };
}

async function stats(): Promise<Stats> {
  const [emails, pending, withCandidates, candidates, high, strong, possible, important, shortlist, deleted, marked, queue] =
    await Promise.all([
      count("emails"),
      count("emails", where("extraction_status", "in", ["pending", "failed"])),
      count("emails", where("has_candidates", "==", true)),
      count("candidates"),
      count("candidates", where("tag_slug", "==", "high-priority")),
      count("candidates", where("tag_slug", "==", "strong")),
      count("candidates", where("tag_slug", "==", "possible")),
      count("candidates", where("important", "==", true), where("deleted", "==", false)),
      count("candidates", where("shortlisted", "==", true), where("deleted", "==", false)),
      count("candidates", where("deleted", "==", true)),
      countMarked(),
      readQueueOverview(),
    ]);
  return {
    emails, emails_pending_extraction: pending, emails_with_candidates: withCandidates, candidates,
    high_priority: high, strong, possible, important, shortlisted: shortlist, deleted, marked, ...queue,
  };
}

async function settings() {
  const row = await getDoc(ref("settings/public"));
  return { ...emptySettings, ...row.data() };
}

export function watchSettings(update: (settings: SettingsStatus) => void, onError: (error: Error) => void) {
  return onSnapshot(ref("settings/public"), (row) => update({ ...emptySettings, ...row.data() }), onError);
}

function researchPath(kind: keyof Pick<ResearchContext, "probes" | "artifacts" | "priority_areas" | "not_useful">) {
  return `researchContext/${kind}/items`;
}

async function createResearch<T>(path: string, fields: object) {
  const record = { ...fields, id: newId(), sort_order: Date.now() };
  await setDoc(ref(`${path}/${record.id}`), record);
  return record as T;
}

async function patchResearch<T>(path: string, id: number, fields: object) {
  const pathToRecord = `${path}/${id}`;
  await updateDoc(ref(pathToRecord), fields);
  return read<T>(pathToRecord);
}

async function removeResearch(path: string, id: number) {
  await deleteDoc(ref(`${path}/${id}`));
  return { ok: true };
}

function unavailable(): never {
  throw new Error(absentWorker);
}

async function enqueue(kind: "search" | "sync" | "extract" | "keep" | "ingest", payload: Record<string, unknown>) {
  const session = await googleSession();
  if (!session) throw new Error("Sign in with Google first.");
  const { uid: owner } = session.user;
  const grant = (await getDocFromServer(session.grant)).data();
  if (!grant) throw new Error("Enter your role token first.");
  const config = await settings();
  if (kind === "search" || kind === "extract" || kind === "ingest") {
    if (!config.openai_configured) unavailable();
  } else if (kind === "sync" && !config.inbox_configured) unavailable();
  else if (kind === "keep" && !config.worker_available) unavailable();
  const id = newId();
  await setDoc(ref(`jobRequests/${id}`), {
    owner, kind, payload, auth_time: session.authTime, role: grant.role, token_hash: grant.token_hash, email: session.email,
    created_at: serverTimestamp(), available_at: serverTimestamp(),
  });
  const queued = { id, owner, created_at: new Date().toISOString() };
  const dispatcher = import.meta.env.VITE_SEARCH_DISPATCH_URL;
  if (!dispatcher || import.meta.env.MODE !== "firebase") return queued;
  if (kind === "sync") {
    const dispatchStatus = await requestDispatch(dispatcher, kind, id, () => session.user.getIdToken(), 2);
    return { ...queued, dispatch_status: dispatchStatus };
  }
  if (kind === "search") {
    void requestDispatch(dispatcher, kind, id, () => session.user.getIdToken(), 1);
  }
  return queued;
}

async function requestDispatch(
  dispatcher: string,
  kind: "search" | "sync",
  id: number,
  getToken: () => Promise<string>,
  attempts: number,
): Promise<"accepted" | "fallback"> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const token = await getToken();
      const response = await fetch(`${dispatcher.replace(/\/$/, "")}/${kind}/${id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        redirect: "error",
        keepalive: true,
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 202) return "accepted";
      if (response.status < 500) break;
    } catch {
      // Retry dispatch for the same durable request after a transient connection failure.
    }
    if (attempt + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return "fallback";
}

function queuedJob(queued: { id: number; created_at: string; dispatch_status?: Job["dispatch_status"] }, kind: string): Job {
  return { id: queued.id, kind, created_at: queued.created_at, status: "queued", dispatch_status: queued.dispatch_status, payload: {}, progress: {}, error: null, finished_at: null };
}

export function watchJob(id: number, update: (job: Job) => void, onError: (error: Error) => void) {
  return onSnapshot(ref(`jobs/${id}`), (snapshot) => {
    if (snapshot.exists()) update(snapshot.data() as Job);
  }, onError);
}

export function watchSearch(id: number, update: (search: IdeaSearchDetail) => void, onError: (error: Error) => void) {
  const path = `searches/${id}`;
  let summary: IdeaSearch | undefined;
  let hits: SearchHit[] | undefined;
  let active = true;
  let savedSummary = false;
  let jobVersion = 0;
  const updateSummary = (next: IdeaSearch) => {
    summary = next;
    if (active && hits) update({ ...next, hits });
  };
  const stopSummary = onSnapshot(ref(path), (snapshot) => {
    if (snapshot.exists()) {
      savedSummary = true;
      updateSummary(snapshot.data() as IdeaSearch);
    }
  }, onError);
  const stopHits = onSnapshot(list(`${path}/hits`), (snapshot) => {
    hits = snapshot.docs.map((row) => row.data() as SearchHit);
    if (active && summary) update({ ...summary, hits });
  }, onError);
  const stopJob = watchJob(id, (job) => {
    if (!savedSummary && (job.status === "queued" || job.status === "running" || job.status === "failed" || job.status === "cancelled")) {
      const version = ++jobVersion;
      firebaseApi.search(id).then((next) => {
        if (active && !savedSummary && version === jobVersion) updateSummary(next);
      }).catch((error) => {
        if (active && !savedSummary && version === jobVersion) onError(error);
      });
    }
  }, (error) => {
    // Viewers can watch shared search results, but job details are private to the requester.
    if ((error as FirestoreError).code !== "permission-denied") onError(error);
  });
  return () => {
    active = false;
    stopJob();
    stopHits();
    stopSummary();
  };
}

function waitForJob(id: number) {
  return new Promise<Job>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      stop();
      reject(new Error("This request is still queued. Refresh its results after the runner processes it."));
    }, 60_000);
    const stop = onSnapshot(ref(`jobs/${id}`), (snapshot) => {
      const status = snapshot.data() as Job | undefined;
      if (!status || (status.status !== "done" && status.status !== "failed")) return;
      clearTimeout(timeout);
      stop();
      if (status.status === "failed") reject(new Error(status.error || "The worker could not complete the request."));
      else resolve(status);
    }, (error) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

const probes = researchPath("probes");
const artifacts = researchPath("artifacts");
const priorities = researchPath("priority_areas");
const exclusions = researchPath("not_useful");

async function ingest(target: "probe" | "artifact", source: "text" | "url" | "pdf", value: string, probeDate: string | null) {
  const queued = await enqueue("ingest", { target, source, value, probe_date: probeDate });
  await waitForJob(queued.id);
  return read<ResearchItem>(`${target === "probe" ? probes : artifacts}/${queued.id}`);
}

async function encodePdf(file: File) {
  if (file.size > 400_000) throw new Error("Choose a text PDF of up to 400 KB.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  const chunks: string[] = [];
  for (let start = 0; start < bytes.length; start += 10_000) {
    chunks.push(String.fromCharCode(...bytes.subarray(start, start + 10_000)));
  }
  return btoa(chunks.join(""));
}

export const firebaseApi: typeof api = {
  authStatus: () => firebaseAuthStatus(),
  unlock: unlockFirebaseRole,
  stats,
  categories,
  candidates: async () => {
    const [snapshot, groups] = await Promise.all([getDocs(candidateQuery(candidatePageSize)), categories()]);
    return snapshot.docs.slice(0, candidatePageSize).map((row) => candidate(row.data(), groups));
  },
  patchCandidate: async (id, fields) => {
    const rowRef = ref(`candidates/${id}`);
    await runTransaction(firebaseClient().db, async (transaction) => {
      const before = (await transaction.get(rowRef)).data();
      if (!before) throw new Error("Candidate not found.");
      const important = fields.important ?? before.important;
      const shortlisted = fields.shortlisted ?? before.shortlisted;
      const deleted = fields.deleted ?? before.deleted;
      const markedAt = important || shortlisted
        ? (before.important || before.shortlisted ? before.marked_at : serverTimestamp())
        : null;
      transaction.update(rowRef, {
        important, shortlisted, deleted, marked_at: markedAt,
        processed: Boolean(important || shortlisted || deleted),
        notes: fields.notes ?? before.notes,
        category_id: fields.clear_category ? null : fields.category_id ?? before.category_id,
      });
    });
    const [saved, groups] = await Promise.all([read<DocumentData>(rowRef.path), categories()]);
    return candidate(saved, groups);
  },
  addCategory: async (value) => {
    const name = value.trim();
    if (!name) throw new Error("Name required.");
    const groups = await categories();
    const existing = groups.find((group) => group.name === name);
    if (existing) return existing;
    const record: Category = { id: newId(), name, sort_order: (groups.at(-1)?.sort_order ?? 0) + 1, is_default: false, deprecated: false };
    await setDoc(ref(`categories/${record.id}`), record);
    return record;
  },
  patchCategory: async (id, fields) => {
    const name = fields.name?.trim();
    if (name === "") throw new Error("Name required.");
    if (name && (await categories()).some((category) => category.id !== id && category.name === name)) {
      throw new Error("A category with that name already exists.");
    }
    return patchResearch<Category>("categories", id, name ? { ...fields, name } : fields);
  },
  email: async (id) => {
    const path = `emails/${id}`;
    const [metadata, parts] = await Promise.all([
      read<EmailDetail>(path), rows<{ text: string }>(`${path}/bodyChunks`, orderBy("part")),
    ]);
    return { ...metadata, body_md: parts.map((part) => part.text).join("") };
  },
  settings,
  researchContext: async () => {
    const [probeRows, artifactRows, priorityRows, notUseful] = await Promise.all([
      rows<ResearchItem>(probes, orderBy("sort_order")), rows<ResearchItem>(artifacts, orderBy("sort_order")),
      rows<ResearchPriority>(priorities, orderBy("sort_order")), rows<ResearchNotUseful>(exclusions, orderBy("sort_order")),
    ]);
    const context = { probes: probeRows, artifacts: artifactRows, priority_areas: priorityRows, not_useful: notUseful };
    return { ...context, source: "Firestore", prompt_preview: researchContextMarkdown(context) };
  },
  createPriority: (fields) => createResearch(priorities, { description: "", ...fields }),
  patchPriority: (id, fields) => patchResearch(priorities, id, fields),
  deletePriority: (id) => removeResearch(priorities, id),
  createProbe: (fields) => createResearch(probes, { description: "", source_url: null, source_kind: "manual", ...fields }),
  patchProbe: (id, fields) => patchResearch(probes, id, fields),
  deleteProbe: (id) => removeResearch(probes, id),
  ingestProbeText: (text, date) => ingest("probe", "text", text, date),
  ingestProbeUrl: (url, date) => ingest("probe", "url", url, date),
  ingestProbePdf: async (file, date) => ingest("probe", "pdf", await encodePdf(file), date),
  createArtifact: (fields) => createResearch(artifacts, { description: "", source_url: null, source_kind: "manual", ...fields }),
  patchArtifact: (id, fields) => patchResearch(artifacts, id, fields),
  deleteArtifact: (id) => removeResearch(artifacts, id),
  ingestArtifactUrl: (url) => ingest("artifact", "url", url, null),
  createNotUseful: (text) => createResearch(exclusions, { text }),
  patchNotUseful: (id, text) => patchResearch(exclusions, id, { text }),
  deleteNotUseful: (id) => removeResearch(exclusions, id),
  llmLogs: ({ kind, limit: size = historyLimit } = {}) =>
    rows<LlmLogDetail>("llmLogs", ...(kind ? [where("kind", "==", kind)] : []), orderBy("created_at", "desc"), limit(Math.min(historyLimit, size))),
  llmLog: (id) => read(`llmLogs/${id}`),
  sync: async () => queuedJob(await enqueue("sync", {}), "sync"),
  extract: async () => queuedJob(await enqueue("extract", {}), "extract"),
  job: async (id) => {
    const status = await getDoc(ref(`jobs/${id}`));
    if (status.exists()) return status.data() as Job;
    const request = await read<{ kind: string; created_at: Timestamp }>(`jobRequests/${id}`);
    return queuedJob({ id, created_at: request.created_at.toDate().toISOString() }, request.kind);
  },
  activeJob: async () => null,
  searchPreview: async ({ date_from = "", date_to = "" }) => {
    const stored = await count("emails", where("date_iso", ">=", date_from), ...(date_to ? [where("date_iso", "<=", date_to)] : []));
    return { date_from, date_to, emails: stored, stored, will_fetch: 0, inbox_configured: false, chunks: 0 };
  },
  createSearch: async ({ question, date_from, date_to }) => {
    if (!date_from || !date_to || date_from > date_to) throw new Error("Select a valid date range.");
    const queued = await enqueue("search", { question: question.trim(), date_from, date_to });
    return {
      id: queued.id, question, date_from, date_to, created_at: queued.created_at, status: "queued",
      emails_total: 0, chunks_total: 0, chunks_done: 0, chunks_failed: 0, hits_total: 0, error: null,
      finished_at: null, phase: "", listed: 0, new_emails: 0, skipped: 0, current: 0,
    };
  },
  searches: async () => {
    const visible: IdeaSearch[] = [];
    let cursor: QueryDocumentSnapshot | undefined;
    do {
      const page = await getDocs(list("searches", orderBy("created_at", "desc"),
        ...(cursor ? [startAfter(cursor)] : []), limit(historyLimit)));
      visible.push(...page.docs.filter((row) => !row.data().archived).map((row) => row.data() as IdeaSearch));
      if (page.size < historyLimit) break;
      cursor = page.docs.at(-1);
    } while (cursor && visible.length < historyLimit);
    return visible.slice(0, historyLimit);
  },
  search: async (id) => {
    const path = `searches/${id}`;
    const summary = await getDoc(ref(path));
    if (summary.exists()) {
      const hits = await rows<SearchHit>(`${path}/hits`);
      return { ...(summary.data() as IdeaSearch), hits };
    }
    const job = await getDoc(ref(`jobs/${id}`));
    const status = job.data() as Job | undefined;
    const request = await getDoc(ref(`jobRequests/${id}`)).catch(() => null);
    const payload = request?.data()?.payload;
    return {
      id, question: payload?.question ?? "", date_from: payload?.date_from ?? null,
      date_to: payload?.date_to ?? null, status: status?.status ?? "queued",
      error: status?.error ?? null, created_at: status?.created_at ?? new Date().toISOString(),
      finished_at: status?.finished_at ?? null, phase: "", emails_total: 0,
      chunks_done: 0, chunks_failed: 0, chunks_total: 0, hits_total: 0,
      listed: 0, new_emails: 0, skipped: 0, current: 0, hits: [],
    };
  },
  keepHit: async (searchId, hitId, body) => {
    const queued = await enqueue("keep", {
      search_id: searchId, hit_id: hitId, tag: body.tag,
      category_id: body.category_id ?? null, notes: body.notes ?? "",
      important: body.important ?? false, shortlisted: body.shortlisted ?? false,
    });
    const result = await waitForJob(queued.id);
    const identifier = result.progress.candidate_id as number;
    const [hit, saved, groups] = await Promise.all([
      read<SearchHit>(`searches/${searchId}/hits/${hitId}`),
      read<DocumentData>(`candidates/${identifier}`),
      categories(),
    ]);
    return { hit, candidate: candidate(saved, groups) };
  },
  deleteSearch: async (id) => {
    const searchRef = ref(`searches/${id}`);
    const summary = await getDocFromServer(searchRef);
    if (summary.exists()) {
      const status = summary.data().status;
      await updateDoc(searchRef, status === "running" || status === "queued" ? { status: "cancelled" } : { archived: true });
    } else {
      await updateDoc(ref(`jobRequests/${id}`), { cancel_requested: true });
    }
    return { ok: true };
  },
};
