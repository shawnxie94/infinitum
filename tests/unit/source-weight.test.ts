import { describe, expect, it } from "vitest";

import {
  DEFAULT_SOURCE_WEIGHT,
  MAX_SOURCE_WEIGHT,
  MIN_SOURCE_WEIGHT,
  normalizeSourceWeight,
  parseOpmlSources,
} from "@/lib/settings/core";

describe("source weight validation and OPML parsing", () => {
  it("normalizes default and boundary source weights", () => {
    expect(normalizeSourceWeight(undefined)).toBe(DEFAULT_SOURCE_WEIGHT);
    expect(normalizeSourceWeight(null)).toBe(DEFAULT_SOURCE_WEIGHT);
    expect(normalizeSourceWeight(MIN_SOURCE_WEIGHT)).toBe(10);
    expect(normalizeSourceWeight(100)).toBe(100);
    expect(normalizeSourceWeight(MAX_SOURCE_WEIGHT)).toBe(200);
  });

  it("rejects out-of-range or non-integer source weights", () => {
    expect(() => normalizeSourceWeight(9)).toThrow(/10.*200/);
    expect(() => normalizeSourceWeight(201)).toThrow(/10.*200/);
    expect(() => normalizeSourceWeight(0)).toThrow(/10.*200/);
    expect(() => normalizeSourceWeight(-10)).toThrow(/10.*200/);
    expect(() => normalizeSourceWeight(100.5)).toThrow(/10.*200/);
    expect(() => normalizeSourceWeight(Number.NaN)).toThrow(/10.*200/);
  });

  it("parses optional weight and isPrimary attributes from OPML outlines", () => {
    const opml = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0" xmlns:infinitum="https://infinitum.app/opml">
  <body>
    <outline text="Primary Feed" xmlUrl="https://primary.example.com/feed.xml" htmlUrl="https://primary.example.com" infinitum:weight="180" infinitum:isPrimary="true" />
    <outline text="Default Feed" xmlUrl="https://default.example.com/feed.xml" htmlUrl="https://default.example.com" />
    <outline text="Invalid Weight Feed" xmlUrl="https://invalid.example.com/feed.xml" htmlUrl="https://invalid.example.com" infinitum:weight="999" infinitum:isPrimary="false" />
  </body>
</opml>`;

    const parsed = parseOpmlSources(opml);
    expect(parsed).toEqual([
      expect.objectContaining({
        name: "Primary Feed",
        weight: 180,
        isPrimary: true,
      }),
      expect.objectContaining({
        name: "Default Feed",
        weight: null,
        isPrimary: null,
      }),
      expect.objectContaining({
        name: "Invalid Weight Feed",
        weight: null,
        isPrimary: false,
      }),
    ]);
  });
});
