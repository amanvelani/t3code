// oxlint-disable effecttsgo/node-builtin-import -- exercise the real byte reader.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";

import { TEST_FORMATS } from "./usageTestFormats.ts";
import {
  readTranscriptRecords as readWithDefaultThreshold,
  type TranscriptParsePosition,
} from "./usageTranscriptReader.ts";

const readTranscriptRecords = (
  path: string,
  provider: keyof typeof TEST_FORMATS,
  position?: TranscriptParsePosition,
) =>
  readWithDefaultThreshold(path, TEST_FORMATS[provider], position, {
    streamingThresholdBytes: 256 * 1024,
  });

let dir: string;
beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-stream-"));
});
afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

const timestamp = "2026-08-01T10:00:00Z";
const content = '工具 output \\" usage token_count '.repeat(40_000);
const claude = (id = "m1", output = 99) => ({
  type: "assistant",
  timestamp,
  sessionId: "s1",
  requestId: `r-${id}`,
  costUSD: 0.25,
  message: {
    content: [{ type: "tool_use", input: { text: content } }],
    id,
    model: "claude-fable-5",
    usage: {
      input_tokens: 100,
      output_tokens: output,
      output_tokens_details: { thinking_tokens: 31 },
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 5,
      speed: "fast",
    },
  },
});
const codex = [
  { type: "session_meta", timestamp, payload: { id: "s1", model_provider: "openai" } },
  { type: "turn_context", timestamp, payload: { model: "gpt-5.6-sol", turn_id: "initial-turn" } },
  {
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: 100,
          output_tokens: 99,
          cached_input_tokens: 20,
          cache_write_input_tokens: 5,
          reasoning_output_tokens: 10,
        },
      },
    },
  },
];
const grok = {
  timestamp: 1785578400,
  params: {
    sessionId: "s1",
    _meta: { agentTimestampMs: 1785578400123 },
    update: {
      sessionUpdate: "turn_completed",
      prompt_id: "p1",
      usage: {
        inputTokens: 100,
        outputTokens: 99,
        costUsdTicks: 2500000000,
        modelUsage: {
          "grok-4.5-build": {
            inputTokens: 100,
            outputTokens: 99,
            cachedReadTokens: 20,
            cacheCreationTokens: 5,
            reasoningTokens: 10,
          },
        },
      },
    },
  },
};

async function scan(
  lines: readonly unknown[],
  provider: keyof typeof TEST_FORMATS,
  name = "history",
) {
  const path = NodePath.join(dir, `${name}.jsonl`);
  await NodeFSP.writeFile(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const result = await readTranscriptRecords(path, provider);
  expect(result).not.toBeNull();
  return result!;
}

describe("large usage records", () => {
  it("keeps Pi model, cost, and fork identity after large assistant content", async () => {
    const entry = {
      type: "message",
      id: "a123abcd",
      timestamp,
      message: {
        role: "assistant",
        provider: "anthropic",
        model: "requested",
        responseModel: "actual",
        content: [{ type: "text", text: content }],
        usage: {
          input: 100,
          output: 99,
          cacheRead: 20,
          cacheWrite: 5,
          cacheWrite1h: 2,
          reasoning: 10,
          cost: { total: 0.25 },
        },
      },
    };
    const result = await scan([{ type: "session", id: "pi-session" }, entry], "pi");
    expect(result.records).toEqual([
      {
        provider: "pi",
        model: "anthropic/actual",
        rateModel: "actual",
        sessionId: "pi-session",
        timestampMs: Date.parse(timestamp),
        totals: {
          uncachedInputTokens: 100,
          outputTokens: 99,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          reasoningTokens: 10,
        },
        cacheCreation1hTokens: 2,
        reportedCostUsd: 0.25,
        speed: "standard",
        dedupeKey: JSON.stringify(["pi", entry.id, timestamp, "anthropic/actual"]),
      },
    ]);
  });

  it("keeps usage after large Claude tool input, including fast-mode cost and dedupe metadata", async () => {
    const result = await scan([claude()], "claude");
    expect(result.records).toEqual([
      {
        provider: "claude",
        timestampMs: Date.parse(timestamp),
        sessionId: "s1",
        model: "claude-fable-5",
        totals: {
          uncachedInputTokens: 100,
          outputTokens: 99,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          reasoningTokens: 31,
        },
        reportedCostUsd: 0.25,
        speed: "fast",
        dedupeKey: "m1:r-m1",
      },
    ]);
  });

  it.each(["codex", "grok"] as const)(
    "matches ordinary %s records with large irrelevant fields in either order",
    async (provider) => {
      const small =
        provider === "codex"
          ? codex
          : provider === "grok"
            ? [grok]
            : [{ ...claude(), message: { ...claude().message, content: [] } }];
      const expected = await scan(small, provider, "small");
      for (const first of [true, false]) {
        const large = small.map((record) =>
          first ? { padding: content, ...record } : { ...record, padding: content },
        );
        const actual = await scan(large, provider);
        expect(actual.records).toEqual(expected.records);
        expect(actual.position.state).toEqual(expected.position.state);
      }
    },
  );

  it("does not count usage-looking text or nested objects inside tool output", async () => {
    const result = await scan(
      [
        { type: "user", padding: content, toolOutput: claude() },
        { padding: content, message: { content: JSON.stringify(claude()) } },
        { type: "assistant", timestamp, message: { model: "claude-fable-5", content: [claude()] } },
      ],
      "claude",
    );
    expect(result.records).toEqual([]);
  });
  it("prices Copilot records from reported AI credits on both parse paths", async () => {
    const entry = {
      type: "session.usage_record",
      id: "event-1",
      timestamp,
      data: {
        usage: {
          model: "gpt-6.1-terra",
          inputTokens: 41_777,
          outputTokens: 1_990,
          cacheReadTokens: 0,
          cacheWriteTokens: 41_774,
          reasoningTokens: 1_406,
          accounting: { sourceSessionId: "session-1", usageId: "usage-1" },
          copilotUsage: { totalNanoAiu: 4_351_935_000 },
        },
      },
    };
    const small = await scan([entry], "copilot", "small-copilot");
    expect(small.records).toHaveLength(1);
    expect(small.records[0]).toMatchObject({
      provider: "copilot",
      model: "gpt-6.1-terra",
      sessionId: "session-1",
      totals: {
        uncachedInputTokens: 3,
        cachedInputTokens: 0,
        cacheCreationTokens: 41_774,
        outputTokens: 1_990,
        reasoningTokens: 1_406,
      },
    });
    expect(small.records[0]?.reportedCostUsd).toBeCloseTo(0.04351935, 10);
    const path = NodePath.join(dir, "large-copilot.jsonl");
    const large = { ...entry, data: { usage: { ...entry.data.usage, discarded: content } } };
    await NodeFSP.writeFile(path, JSON.stringify(large) + "\n");
    expect((await readTranscriptRecords(path, "copilot"))?.records).toEqual(small.records);
  });

  it("prices copilot-relay records from their reported AI credits", async () => {
    const entry = {
      type: "copilot.relay_usage",
      id: "upstream-1",
      timestamp,
      copilot_usage: {
        total_nano_aiu: 5_352_640_000,
        token_details: [
          { model: "claude-opus-5.5", token_type: "input", token_count: 12 },
          { model: "claude-opus-5.5", token_type: "cache_read", token_count: 300 },
          { model: "claude-opus-5.5", token_type: "cache_write", token_count: 40 },
          { model: "claude-opus-5.5", token_type: "output", token_count: 7 },
        ],
      },
    };
    const [record] = (await scan([entry], "copilot", "copilot-usage.2026-08-01")).records;
    expect(record).toMatchObject({
      provider: "copilot",
      model: "claude-opus-5.5",
      totals: {
        uncachedInputTokens: 12,
        cachedInputTokens: 300,
        cacheCreationTokens: 40,
        outputTokens: 7,
        reasoningTokens: 0,
      },
    });
    expect(record?.reportedCostUsd).toBeCloseTo(0.0535264, 10);
  });
});
