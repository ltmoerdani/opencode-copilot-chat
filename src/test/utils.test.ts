import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compactErrorCode,
  escapeHtml,
  firstString,
  formatCount,
  formatRelativeTime,
  formatTokenCount,
  formatUsd,
  getErrorMessage,
  isRecord,
  parseJsonSafe,
  positiveNumber,
  replaceLoneSurrogates,
  sleep,
  sleepWithCancellation,
  sliceCodePointSafe,
  stringifyJsonPayload,
  toFiniteNumber,
  type LikeCancellationToken,
} from "../utils.js";

describe("utils — isRecord", () => {
  it("accepts plain objects and rejects everything else", () => {
    assert.ok(isRecord({}));
    assert.ok(isRecord({ a: 1 }));
    assert.ok(!isRecord(null));
    assert.ok(!isRecord(undefined));
    assert.ok(!isRecord("x"));
    assert.ok(!isRecord(42));
    // NOTE: arrays intentionally pass isRecord — this matches the historical
    // helper used across the codebase (typeof object && !== null).
    assert.ok(isRecord([]));
    assert.ok(!isRecord(() => undefined));
  });
});

describe("utils — firstString", () => {
  it("returns the first defined, non-empty, trimmed string", () => {
    assert.equal(firstString(undefined, null, 42, "  hi  "), "hi");
    assert.equal(firstString("", "  ", "x"), "x");
    assert.equal(firstString("a", "b"), "a");
    assert.equal(firstString(undefined), undefined);
  });
});

describe("utils — compactErrorCode", () => {
  it("lowercases and strips non-alphanumeric characters", () => {
    assert.equal(compactErrorCode("Router.Unavailable"), "routerunavailable");
    assert.equal(compactErrorCode("GoSubscription: Monthly-Limit Exceeded!"), "gosubscriptionmonthlylimitexceeded");
    assert.equal(compactErrorCode("HTTP 429 — rate_limit"), "http429ratelimit");
  });
});

describe("utils — positiveNumber", () => {
  it("returns floored positive finite numbers only", () => {
    assert.equal(positiveNumber(12.7), 12);
    assert.equal(positiveNumber(1), 1);
    assert.equal(positiveNumber(0), undefined);
    assert.equal(positiveNumber(-5), undefined);
    assert.equal(positiveNumber(Number.NaN), undefined);
    assert.equal(positiveNumber(Number.POSITIVE_INFINITY), undefined);
    assert.equal(positiveNumber("12"), undefined);
    assert.equal(positiveNumber(undefined), undefined);
  });
});

describe("utils — toFiniteNumber", () => {
  it("clamps numeric values into [min, max]", () => {
    assert.equal(toFiniteNumber(0.2, 0.2), 0.2);
    assert.equal(toFiniteNumber(-1, 0.2, 0, 2), 0);
    assert.equal(toFiniteNumber(99, 0.2, 0, 2), 2);
    assert.equal(toFiniteNumber("0.5", 0.2), 0.2);
    assert.equal(toFiniteNumber(Number.NaN, 5), 5);
    assert.equal(toFiniteNumber(undefined, 5), 5);
  });
});

describe("utils — getErrorMessage", () => {
  it("extracts message from Error and stringifies anything else", () => {
    assert.equal(getErrorMessage(new Error("boom")), "boom");
    assert.equal(getErrorMessage("raw string"), "raw string");
    assert.equal(getErrorMessage(42), "42");
    assert.equal(getErrorMessage(null), "null");
  });
});

describe("utils — parseJsonSafe", () => {
  it("parses valid JSON and returns undefined on garbage", () => {
    assert.deepEqual(parseJsonSafe('{"a":1}'), { a: 1 });
    assert.equal(parseJsonSafe("not json"), undefined);
    assert.equal(parseJsonSafe(""), undefined);
  });
});

describe("utils — formatUsd", () => {
  it("formats two-decimal dollars", () => {
    assert.equal(formatUsd(12.3), "$12.30");
    assert.equal(formatUsd(0), "$0.00");
    assert.equal(formatUsd(1.005), "$1.00");
  });

  it("keeps sub-cent spend visible", () => {
    assert.equal(formatUsd(0.005), "$0.0050");
    assert.equal(formatUsd(0.0002), "$0.0002");
  });

  it("compacts large amounts", () => {
    assert.equal(formatUsd(1_500), "$1.50K");
    assert.equal(formatUsd(1_234_567), "$1.23M");
  });

  it("places the sign before the currency symbol", () => {
    assert.equal(formatUsd(-5), "-$5.00");
    assert.equal(formatUsd(-1_500), "-$1.50K");
    assert.equal(formatUsd(-0.005), "-$0.0050");
  });
});

describe("utils — formatTokenCount", () => {
  it("formats compact token counts", () => {
    assert.equal(formatTokenCount(0), "0");
    assert.equal(formatTokenCount(999), "999");
    assert.equal(formatTokenCount(1_234), "1.2k");
    assert.equal(formatTokenCount(12_345), "12k");
    assert.equal(formatTokenCount(1_234_567), "1.2M");
  });

  it("handles billions and trillions", () => {
    assert.equal(formatTokenCount(1_234_567_890), "1.2B");
    assert.equal(formatTokenCount(2_000_000_000_000), "2.0T");
  });

  it("formatCount compacts request-style counts", () => {
    assert.equal(formatCount(999), "999");
    assert.equal(formatCount(1_715), "1.7k");
    assert.equal(formatCount(12_345), "12k");
    assert.equal(formatCount(1_234_567), "1.2M");
  });

  it("escalates units when rounding would overflow", () => {
    assert.equal(formatTokenCount(999_500), "1.0M");
    assert.equal(formatTokenCount(999_999_500), "1.0B");
    assert.equal(formatTokenCount(999_999_999_500), "1.0T");
  });
});

describe("utils — formatRelativeTime", () => {
  it("renders compact relative times", () => {
    const from = new Date(1_000_000_000_000);
    assert.equal(formatRelativeTime(new Date(from.getTime() - 5_000), from), "now");
    assert.equal(formatRelativeTime(new Date(from.getTime() + 30_000), from), "1m");
    assert.equal(formatRelativeTime(new Date(from.getTime() + 5 * 60_000), from), "5m");
    assert.equal(formatRelativeTime(new Date(from.getTime() + 60 * 60_000), from), "1h");
    assert.equal(formatRelativeTime(new Date(from.getTime() + 2 * 60 * 60_000 + 20 * 60_000), from), "2h 20m");
    assert.equal(formatRelativeTime(new Date(from.getTime() + 26 * 60 * 60_000), from), "1d 2h");
  });
});

describe("utils — escapeHtml", () => {
  it("escapes the four HTML-significant characters", () => {
    assert.equal(escapeHtml(`<a href="x&y">`), "&lt;a href=&quot;x&amp;y&quot;&gt;");
    assert.equal(escapeHtml("plain"), "plain");
  });

  it("escapes single quotes for single-quoted attribute contexts", () => {
    assert.equal(escapeHtml("it's a 'test'"), "it&#39;s a &#39;test&#39;");
  });
});

describe("utils — sliceCodePointSafe", () => {
  const emoji = "😀"; // U+1F600: two UTF-16 code units

  it("returns the input untouched when it already fits", () => {
    assert.equal(sliceCodePointSafe("abc", 3), "abc");
    assert.equal(sliceCodePointSafe("abc", 99), "abc");
    assert.equal(sliceCodePointSafe("", 5), "");
  });

  it("truncates to the requested length when no pair straddles the cut", () => {
    assert.equal(sliceCodePointSafe("abcdef", 3), "abc");
  });

  it("never splits a surrogate pair", () => {
    // "a😀b": cutting at index 2 would keep the high surrogate alone.
    const cut = sliceCodePointSafe(`a${emoji}b`, 2);
    assert.equal(cut, "a", "drops the half pair instead of keeping a lone surrogate");
    assert.ok(!/\p{Cs}/u.test(cut), "result must be well-formed");
  });

  it("keeps a complete pair that ends exactly at the limit", () => {
    assert.equal(sliceCodePointSafe(`a${emoji}`, 3), `a${emoji}`);
  });

  it("returns an empty string for non-positive limits", () => {
    assert.equal(sliceCodePointSafe(`a${emoji}`, 0), "");
    assert.equal(sliceCodePointSafe(`a${emoji}`, -1), "");
  });
});

describe("utils — replaceLoneSurrogates", () => {
  const high = "\uD83D";
  const low = "\uDE00";
  const pair = `${high}${low}`;

  it("leaves well-formed strings identical and reports zero replacements", () => {
    const clean = `hi ${pair} there \u00e9`;
    const result = replaceLoneSurrogates(clean);
    assert.equal(result.text, clean);
    assert.equal(result.replaced, 0);
  });

  it("replaces a lone high surrogate", () => {
    const result = replaceLoneSurrogates(`a${high}b`);
    assert.equal(result.text, "a\uFFFDb");
    assert.equal(result.replaced, 1);
  });

  it("replaces a lone low surrogate", () => {
    const result = replaceLoneSurrogates(`a${low}b`);
    assert.equal(result.text, "a\uFFFDb");
    assert.equal(result.replaced, 1);
  });

  it("never touches a well-formed pair", () => {
    const result = replaceLoneSurrogates(`a${pair}b`);
    assert.equal(result.text, `a${pair}b`);
    assert.equal(result.replaced, 0);
  });

  it("counts every lone unit across a longer string", () => {
    const result = replaceLoneSurrogates(`${high}x${low}x${high}`);
    assert.equal(result.replaced, 3);
  });
});

describe("utils — stringifyJsonPayload", () => {
  const high = "\uD83D";

  it("is byte-identical to JSON.stringify for well-formed bodies", () => {
    const body = { model: "m", messages: [{ role: "user", content: "hello 😀 नमस्ते" }], n: 3, ok: true, nested: { a: [1, 2] } };
    const result = stringifyJsonPayload(body);
    assert.equal(result.payload, JSON.stringify(body));
    assert.equal(result.replacedSurrogates, 0);
  });

  it("normalizes a lone surrogate in a nested string value", () => {
    const body = { messages: [{ role: "tool", content: `x${high}` }] };
    const result = stringifyJsonPayload(body);
    assert.ok(!result.payload.includes("\\ud83d"), `payload must not contain a lone escape: ${result.payload}`);
    assert.equal(result.replacedSurrogates, 1);
    const parsed = JSON.parse(result.payload) as { messages: { content: string }[] };
    assert.equal(parsed.messages[0].content, "x\uFFFD", "the lone surrogate becomes U+FFFD");
  });

  it("round-trips a normalized payload through JSON.parse", () => {
    const body = { text: `a${high}b`, other: "plain" };
    const parsed = JSON.parse(stringifyJsonPayload(body).payload) as { text: string; other: string };
    assert.equal(parsed.other, "plain");
    assert.ok(!/\p{Cs}/u.test(parsed.text));
  });
});

describe("utils — sleep / sleepWithCancellation", () => {
  const cancelledToken: LikeCancellationToken = {
    isCancellationRequested: true,
    onCancellationRequested: () => ({ dispose: () => undefined }),
  };

  it("sleep resolves after the delay", async () => {
    const started = Date.now();
    await sleep(15);
    assert.ok(Date.now() - started >= 10);
  });

  it("sleep rejects with AbortError when already cancelled", async () => {
    await assert.rejects(sleep(50, cancelledToken), { name: "AbortError" });
  });

  it("sleepWithCancellation resolves immediately when already cancelled", async () => {
    await sleepWithCancellation(5_000, cancelledToken);
  });

  it("sleepWithCancellation resolves after the delay", async () => {
    const started = Date.now();
    await sleepWithCancellation(15, { ...cancelledToken, isCancellationRequested: false });
    assert.ok(Date.now() - started >= 10);
  });
});
