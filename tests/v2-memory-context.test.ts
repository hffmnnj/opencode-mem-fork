import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const directory = mkdtempSync(join(tmpdir(), "opencode-mem-v2-context-"));
let result: any;

afterAll(() => rmSync(directory, { recursive: true, force: true }));

beforeAll(() => {
  // Isolate module mocks from the suite. Drive the real shared plugin and
  // adapter with no database, provider calls, or actual host sessions.
  const child = Bun.spawnSync([
    process.execPath,
    fileURLToPath(new URL("./fixtures/v2-memory-context.mjs", import.meta.url)),
    directory,
  ]);
  expect(child.exitCode).toBe(0);
  expect(child.stderr.toString()).toBe("");
  result = JSON.parse(child.stdout.toString().trim());
});

const context = (text: string) => ["<memory_context>" + text + "</memory_context>"];

describe("v2 memory context lifecycle", () => {
  it("retains first-turn context across later prompts and model steps", () => {
    expect(result.first).toEqual(context("original project knowledge"));
    expect(result.second).toEqual(result.first);
    expect(result.modelStep).toEqual(result.first);
    expect(result.firstLookups).toBe(1);
  });

  it("rebuilds cold context after reload without capturing a synthetic user prompt", () => {
    expect(result.resumed).toEqual(context("new project knowledge"));
    expect(result.afterResume).toEqual(result.resumed);
    expect(result.resumeCaptured).toBe(0);
    expect(result.alwaysResumed).toEqual(context("after empty lookup"));
    expect(result.alwaysResumeCaptured).toBe(0);
    expect(result.coldPrompt).toEqual(context("cold prompt knowledge"));
  });

  it("keeps session caches separate", () => {
    expect(result.noHistory).toEqual([]);
    expect(result.otherSession).toEqual(context("other session knowledge"));
    expect(result.originalSessionAfterOther).toEqual(result.resumed);
  });

  it("applies current-session and age filters when restoring cold context", () => {
    expect(result.filteredResume).toEqual(context("eligible knowledge"));
    expect(result.stricterThreshold).toEqual([]);
    expect(result.restoredThreshold).toEqual(context("eligible knowledge"));
  });

  it("refreshes one context block on each always-mode user turn", () => {
    expect(result.alwaysFirst).toEqual(context("other session knowledge"));
    expect(result.alwaysSecond).toEqual(context("refreshed project knowledge"));
  });

  it("removes stale context after empty or failed refreshes and allows recovery", () => {
    expect(result.empty).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.recovered).toEqual(context("after empty lookup"));
    expect(result.retried).toEqual(result.recovered);
  });

  it("honors disabled and unconfigured injection", () => {
    expect(result.budgetDisabled).toEqual([]);
    expect(result.disabled).toEqual([]);
    expect(result.unconfigured).toEqual([]);
  });

  it("suppresses internal, injected-only, and blank prompts without capturing them", () => {
    expect(result.internalPrompt).toEqual([]);
    expect(result.injectedOnly).toEqual([]);
    expect(result.blank).toEqual([]);
    expect(result.internalResume).toEqual([]);
    expect(result.realAfterInternal).toEqual(context("after empty lookup"));
    expect(result.captures).toHaveLength(12);
    expect(result.captures.every((capture: any) => capture.messageID.startsWith("msg-"))).toBe(
      true
    );
    expect(result.authored).toBe("authored first prompt");
  });

  it("rejects restored text as capture input and recovers the earlier authored cold query", () => {
    expect(result.restoredPrompt).toEqual([]);
    expect(result.restoredCapturedDelta).toBe(0);
    expect(result.restoredCold).toEqual(context("restored cold knowledge"));
    expect(result.restoredColdQuery).toBe("earlier authored cold query");
    expect(
      result.queries.every((entry: any) => !String(entry.query).includes("Restored Session Memory"))
    ).toBe(true);
    expect(result.queries.some((entry: any) => entry.query === "earlier authored cold query")).toBe(
      true
    );
  });

  it("retrieves authored project queries with a wider scored pool, not recent lists", () => {
    expect(result.queries[0]).toEqual({
      query: "authored first prompt",
      tag: "fixture-project",
      scope: "project",
      limit: 32,
    });
    // First mode keeps its first-query cache until reload; the reload itself
    // may legitimately retrieve the latest authored second prompt.
    expect(result.firstLookups).toBe(1);
    expect(result.queries.some((entry: any) => entry.query === "second always prompt")).toBe(true);
    expect(result.queries.some((entry: any) => entry.query === "actual ranking query")).toBe(true);
    expect(result.queries.every((entry: any) => !entry.query.includes("injected text"))).toBe(true);
  });

  it("preserves V1 synthetic-part injection and first-turn history policy", () => {
    expect(result.v1First).toHaveLength(2);
    expect(result.v1First[0].synthetic).toBe(true);
    expect(result.v1Later).toEqual([{ type: "text", text: "later v1 prompt" }]);
  });
  it("exposes raw hybrid scores and reports the returned search count accurately", () => {
    expect(result.search.count).toBe(1);
    expect(result.search.results).toHaveLength(1);
    expect(result.search.total).toBeGreaterThan(1);
    expect(result.search.results[0].score).toBe(0.73);
    expect(result.search.results[0].scoreKind).toBe("hybrid");
    expect(result.search.results[0].similarity).toBe(73);
    expect(result.search.results[0].observedAt).toBe(123456789);
    expect(result.search.results[0].freshness).toBe("unknown");
    expect(result.zeroSearch.count).toBe(0);
    expect(result.zeroSearch.results).toEqual([]);
  });
  it("packs later candidates through the real plugin after a top memory exceeds the budget", () => {
    expect(result.packing).toHaveLength(1);
    const block = result.packing[0];
    expect(block.length).toBeLessThanOrEqual(900);
    expect(block.match(/<memory /g)).toHaveLength(2);
    expect(block).toContain("packing survivor alpha");
    expect(block).toContain("packing survivor beta");
    expect(block).not.toContain("oversized");
    expect(block).not.toContain("packing extra gamma");
  });
});

describe("lean automatic recall", () => {
  it("renders the relevant fact with provenance but no evidence payload or diagnostics", () => {
    expect(result.leanRecall).toHaveLength(1);
    const block: string = result.leanRecall[0];
    expect(block).toContain("Use memory search for evidence and more facts.");
    expect(block).toContain("deployment runbook lives in ops/runbook.md");
    expect(block).toContain('id="relevant-fact"');
    expect(block).toContain('session_id="origin-session"');
    expect(block).toContain('created_at="2026-11-30T12:00:00.000Z"');
    expect(block).toContain('observed_at="2023-11-14T22:13:20.000Z"');
    expect(block).toContain('nature="durable"');
    expect(block).toContain('kind="procedure"');
    expect(block.match(/<memory /g)).toHaveLength(3);
    expect(block).not.toContain("score=");
    expect(block).not.toContain("score_kind=");
    expect(block).not.toContain("freshness=");
    expect(block).not.toContain("jev_");
    expect(block).not.toContain("source_excerpt");
    expect(block).not.toContain("code_anchor");
    expect(block).not.toContain("raw quote from history");
    expect(block).not.toContain("anchor quote line");
  });

  it("filters confidently irrelevant hits before dedup and keeps unassessed similarity filters", () => {
    const block: string = result.leanRecall[0];
    // The later relevant copy survives because the earlier irrelevant copy is
    // dropped before dedup can claim the content key.
    expect(block).toContain("Duplicate Content Fact");
    expect(block).not.toContain("duplicate content fact");
    expect(block).toContain("unassessed teammate note");
    expect(block).not.toContain("assessed irrelevant noise");
    // Ordering puts this unassessed hit ahead of a survivor, so a missing
    // threshold check would displace real context instead of hiding silently.
    expect(block).not.toContain("below threshold fact");
  });

  it("caps the lean profile at 800 characters", () => {
    const inner = /<user_profile>\n([\s\S]*?)\n<\/user_profile>/.exec(result.leanRecall[0])?.[1];
    expect(inner).toContain("profile fact: prefers small reviewable commits");
    expect(inner).toContain("[…profile truncated to fit context budget]");
    expect(String(inner).length).toBeLessThanOrEqual(800);
  });

  it("keeps full evidence in explicit search", () => {
    expect(result.leanSearch.count).toBe(1);
    const hit = result.leanSearch.results[0];
    expect(hit).toMatchObject({
      id: "explicit-evidence",
      content: "explicit search evidence fact",
      similarity: 88,
      score: 0.88,
      scoreKind: "hybrid",
      observedAt: 1700000000000,
      freshness: "unknown",
      nature: "durable",
      kind: "procedure",
    });
    expect(hit.evidence).toEqual([
      { messageId: "msg-source", role: "user", quote: "raw quote from history" },
    ]);
    expect(hit.codeAnchors).toEqual([
      {
        path: "ops/runbook.md",
        line: 12,
        sha: "a".repeat(40),
        verifiedAt: "2026-01-02T03:04:05.000Z",
        quote: "anchor quote line",
      },
    ]);
    expect(hit.jev).toEqual({
      model: "fixture-jev",
      choice: "relevant",
      probabilities: { relevant: 0.8 },
    });
  });

  it("restores compaction context with the full evidence payload", () => {
    const block: string = result.restoredEvidence;
    expect(block).toContain("restored deployment procedure fact");
    expect(block).toContain('score="0.050"');
    expect(block).toContain('freshness="unknown"');
    expect(block).toContain('jev_relevance="relevant"');
    expect(block).toContain(
      '<source_excerpt message_id="msg-restored-source" role="user">restored raw quote</source_excerpt>'
    );
    expect(block).toContain(
      `<code_anchor path="ops/runbook.md" line="34" revision="${"b".repeat(40)}" verified_at="2026-01-02T03:04:05.000Z">restored anchor quote</code_anchor>`
    );
  });

  it("skips a greeting without a lookup, then recalls on the next authored query", () => {
    expect(result.greetingContext).toEqual([]);
    expect(result.greetingLookups).toBe(0);
    expect(result.greetingCapture).toBe("Hello!");
    expect(result.helloQueries).toBe(0);
    expect(result.greetingQueryFound).toBe(true);
    expect(result.greetingRecall).toHaveLength(1);
    expect(result.greetingRecall[0]).toContain("deployment runbook lives in ops/runbook.md");
    expect(result.laterGreetingRecall).toEqual(result.greetingRecall);
    expect(result.laterGreetingLookups).toBe(0);
    expect(result.emptyGreetingContext).toEqual([]);
    expect(result.emptyGreetingLookups).toBe(0);
  });
});
