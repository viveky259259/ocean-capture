import { chatEdits, requestAt } from "./capture.ts";
import { blameLine, fileHistory, newerThan, type CommitInfo, type Repo } from "./git.ts";
import type { Index, LinkHow, Store, StoredEvent, StoredSession } from "./store.ts";

const LINK_RANK: Record<LinkHow, number> = { "commit-output": 0, files: 1, time: 2 };

export const LINK_TEXT: Record<LinkHow, string> = {
  "commit-output": "the chat ran this commit",
  files: "the chat edited a file in this commit",
  time: "weak: the commit was made while the chat was running",
};

/** The shortest part of a line that can tie it to the edit that added it. */
const MIN_PIECE = 12;

/** With several agents in one repository many chats are "running" at any commit; listing them all explains nothing. */
const MAX_WEAK_CHATS = 3;

export interface WhyChat {
  id: string;
  agent: string;
  title: string | null;
  link: LinkHow;
  request: WhyRequest | null;
  /** True when `request` is the one whose edit wrote the asked line, found by the line's text; false when it is the commit's request. */
  wroteLine: boolean;
  /**
   * The chat's other requests that edited this file before the commit: a short "yes, commit" needs them. With
   * `wroteLine`, they can include requests after `request`.
   */
  earlier: WhyRequest[];
}

export interface WhyRequest {
  n: number;
  at: string | null;
  text: string;
  events: [number, number];
}

export interface WhyCommit {
  sha: string;
  at: string;
  author: string;
  subject: string;
  /** What the file was called in this commit, when it was renamed since. */
  path: string;
  chats: WhyChat[];
  /** Chats that were only running at the time, beyond the few listed: a weak link that many chats can share. */
  moreRunning: number;
  /** No chat is linked and the last `capture` had not seen the commit (made or fetched since): capturing again may link one. */
  afterCapture: boolean;
}

export interface WhyResult {
  file: string;
  line: number | null;
  /** True when the asked line has changes that are not committed yet. */
  uncommittedLine: boolean;
  commits: WhyCommit[];
  /** Chats that edited the file with an edit tool but have no linked commit carrying it. */
  uncommitted: WhyChat[];
  /** True when at least one chat explains the file or line. */
  explained: boolean;
  /** True when a listed commit has no chat because it was made after the last `capture`. */
  afterCapture: boolean;
}

function requestOf(session: StoredSession, n: number | null): WhyRequest | null {
  const request = session.requests.find((candidate) => candidate.n === n);
  return request === undefined ? null : { n: request.n, at: request.at, text: request.text, events: [request.event, request.lastEvent] };
}

function chatFor(session: StoredSession, how: LinkHow, requestNumber: number | null): WhyChat {
  return { id: session.id, agent: session.agent, title: session.title, link: how, request: requestOf(session, requestNumber), wroteLine: false, earlier: [] };
}

/**
 * The request whose edit wrote this line before the commit: the last edit of the file whose added text is the line,
 * or a piece of it (an edit can change part of a line). Null when no edit says what it added in a way that matches.
 */
function lineRequest(session: StoredSession, names: ReadonlySet<string>, text: string, upTo: number): number | null {
  const line = text.trim();
  if (line.length < 4) return null;
  const edits = chatEdits(session).filter((candidate) => candidate.at <= upTo && names.has(candidate.path));
  // The line exactly as an edit added it first; a piece of it only when the piece is long enough to mean something,
  // so a common line such as `} else {` is not credited to whichever edit last added one.
  const edit =
    edits.findLast((candidate) => candidate.added.includes(line)) ??
    edits.findLast((candidate) => candidate.added.some((added) => Math.min(added.length, line.length) >= MIN_PIECE && (line.includes(added) || added.includes(line))));
  return edit === undefined ? null : requestAt(session.requests, edit.event);
}

/** The chats and commits behind a file, or behind one line of it. Git decides the commits; the store explains them. */
export function why(repo: Repo, store: Store, file: string, line: number | null, limit: number): WhyResult {
  const index: Index = store.readIndex();
  const loaded = new Map<string, StoredSession | null>();
  const load = (id: string): StoredSession | null => {
    if (!loaded.has(id)) loaded.set(id, store.readSession(id));
    return loaded.get(id) ?? null;
  };

  let found: { commit: CommitInfo; path: string }[];
  let uncommittedLine = false;
  let lineText: string | null = null;
  if (line === null) {
    found = fileHistory(repo.root, file, limit).map((commit) => ({ commit, path: commit.files[0]?.path ?? file }));
  } else {
    const blamed = blameLine(repo.root, file, line);
    uncommittedLine = blamed.commit === null;
    lineText = blamed.text;
    found = blamed.commit === null ? [] : [{ commit: blamed.commit, path: blamed.path }];
  }

  const commits: WhyCommit[] = [];
  const explainedBy = new Set<string>();
  for (const { commit, path } of found) {
    const links = [...(index.commits[commit.sha] ?? [])].sort((a, b) => LINK_RANK[a.how] - LINK_RANK[b.how]);
    // A weak link is only worth showing when nothing stronger ties this commit to a chat.
    const best = links[0]?.how;
    const chats: WhyChat[] = [];
    let moreRunning = 0;
    for (const link of links) {
      if (best !== undefined && best !== "time" && link.how === "time") continue;
      if (link.how === "time" && chats.length >= MAX_WEAK_CHATS) {
        moreRunning += 1;
        continue;
      }
      const session = load(link.id);
      if (session === null) continue;
      const chat = chatFor(session, link.how, link.request);
      if (link.how !== "time") {
        // For one line, the request that wrote it beats the commit's request, which is only the last one that edited the commit's files.
        const names = new Set([file, path]);
        const wrote = lineText === null ? null : lineRequest(session, names, lineText, commit.at + 999);
        if (wrote !== null) {
          chat.request = requestOf(session, wrote);
          chat.wroteLine = true;
        }
        const chosen = chat.request?.n ?? null;
        const before = new Set<number>();
        for (const name of names) {
          for (const touch of index.touches[name] ?? []) {
            if (touch.id === link.id && touch.request !== null && touch.request !== chosen && (touch.at ?? "") <= new Date(commit.at + 999).toISOString()) before.add(touch.request);
          }
        }
        chat.earlier = [...before]
          .sort((a, b) => b - a)
          .slice(0, MAX_WEAK_CHATS)
          .flatMap((n) => requestOf(session, n) ?? []);
      }
      chats.push(chat);
      explainedBy.add(link.id);
    }
    // Unknown (false) for a store written before tips were recorded.
    const afterCapture = chats.length === 0 && index.tips !== undefined && newerThan(repo.root, commit.sha, index.tips);
    commits.push({ sha: commit.sha, at: new Date(commit.at).toISOString(), author: commit.author, subject: commit.subject, path, chats, moreRunning, afterCapture });
  }

  const uncommitted: WhyChat[] = [];
  const names = new Set([file, ...found.map((entry) => entry.path)]);
  for (const name of names) {
    for (const touch of index.touches[name] ?? []) {
      const session = load(touch.id);
      if (session === null) continue;
      // Not "uncommitted" when a commit linked to this chat carries the file and was made after the edit.
      const carried = session.commits.some((commit) => commit.how !== "time" && commit.at >= (touch.at ?? "").slice(0, 19) && commit.files.some((entry) => names.has(entry.path)));
      if (carried || uncommitted.some((chat) => chat.id === touch.id && chat.request?.n === touch.request)) continue;
      uncommitted.push(chatFor(session, "files", touch.request));
    }
  }
  uncommitted.sort((a, b) => (b.request?.at ?? "").localeCompare(a.request?.at ?? ""));
  return {
    file,
    line,
    uncommittedLine,
    commits,
    uncommitted,
    explained: explainedBy.size > 0 || uncommitted.length > 0,
    afterCapture: commits.some((commit) => commit.afterCapture),
  };
}

export interface SearchHit {
  id: string;
  agent: string;
  score: number;
  request: { n: number; at: string | null; text: string; events: [number, number] };
  snippet: string;
  commits: string[];
}

/** Words as they are compared: lower case, letters and digits, at least two characters. */
export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
}

function snippetOf(events: readonly StoredEvent[], terms: ReadonlySet<string>): string {
  for (const event of events) {
    const lower = event.text.toLowerCase();
    for (const term of terms) {
      const at = lower.indexOf(term);
      if (at === -1) continue;
      const start = Math.max(0, at - 70);
      const piece = event.text.slice(start, at + term.length + 110).replace(/\s+/g, " ").trim();
      return `${start > 0 ? "..." : ""}${piece}${at + term.length + 110 < event.text.length ? "..." : ""}`;
    }
  }
  return "";
}

/**
 * Finds past requests by their words, over the stored chat text itself: no model and no index beyond the files.
 * Each request, with everything said and done until the next one, is one document, ranked with BM25; words in the
 * request itself count three times.
 */
export function search(store: Store, query: string, limit: number): SearchHit[] {
  const terms = new Set(tokenize(query));
  if (terms.size === 0) return [];
  interface Doc {
    session: StoredSession;
    request: StoredSession["requests"][number];
    events: StoredEvent[];
    counts: Map<string, number>;
    length: number;
  }
  const docs: Doc[] = [];
  const containing = new Map<string, number>();
  for (const id of store.sessionIds()) {
    const session = store.readSession(id);
    if (session === null) continue;
    for (const request of session.requests) {
      const events = session.events.slice(request.event - 1, request.lastEvent);
      const counts = new Map<string, number>();
      let length = 0;
      for (const event of events) {
        const weight = event.n === request.event ? 3 : 1;
        for (const token of tokenize(event.text)) {
          length += 1;
          if (terms.has(token)) counts.set(token, (counts.get(token) ?? 0) + weight);
        }
      }
      if (counts.size === 0) continue;
      for (const term of counts.keys()) containing.set(term, (containing.get(term) ?? 0) + 1);
      docs.push({ session, request, events, counts, length });
    }
  }
  if (docs.length === 0) return [];
  const average = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length;
  const hits: SearchHit[] = docs.map((doc) => {
    let score = 0;
    for (const [term, count] of doc.counts) {
      const idf = Math.log(1 + (docs.length - (containing.get(term) ?? 0) + 0.5) / ((containing.get(term) ?? 0) + 0.5));
      score += (idf * count * 2.2) / (count + 1.2 * (0.25 + (0.75 * doc.length) / average));
    }
    // A request that holds every word asked for comes before one that repeats a single word often.
    score *= 1 + doc.counts.size / terms.size;
    return {
      id: doc.session.id,
      agent: doc.session.agent,
      score: Math.round(score * 1000) / 1000,
      request: { n: doc.request.n, at: doc.request.at, text: doc.request.text, events: [doc.request.event, doc.request.lastEvent] },
      snippet: snippetOf(doc.events, terms),
      commits: doc.session.commits.filter((commit) => commit.request === doc.request.n && commit.how !== "time").map((commit) => commit.sha),
    };
  });
  hits.sort((a, b) => b.score - a.score || (b.request.at ?? "").localeCompare(a.request.at ?? ""));
  return hits.slice(0, limit);
}
