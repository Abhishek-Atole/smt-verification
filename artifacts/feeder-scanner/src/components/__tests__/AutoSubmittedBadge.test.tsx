// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { afterEach } from "vitest";
import { AutoSubmittedBadge } from "../AutoSubmittedBadge";

// Phase 1.4 — the shop-floor badge. Two things matter and only two: it shows the sentence the
// SERVER rendered, and it does not invent one of its own. The second is the one that rots — a
// locally-composed label here would be a fourth copy of the same wording, free to drift from the
// report PDF and the xlsx header.
afterEach(cleanup);

describe("AutoSubmittedBadge", () => {
  test("renders the server's sentence verbatim", () => {
    const label = "Auto-submitted, incomplete: 2 feeders missing at submit time";
    render(<AutoSubmittedBadge label={label} />);

    expect(screen.getByText(label)).toBeTruthy();
  });

  test("does not reword, shorten or capitalise what it is given", () => {
    // A distinctive string: if the component ever starts composing text, this stops matching.
    const label = "SENTENCE THE SERVER SENT";
    render(<AutoSubmittedBadge label={label} />);

    expect(screen.getByText(label)).toBeTruthy();
  });

  test("carries the full sentence as a title, so a cramped column is still readable on hover", () => {
    const label = "Auto-submitted, incomplete: 12 feeders missing at submit time";
    render(<AutoSubmittedBadge label={label} />);

    expect(screen.getByText(label).getAttribute("title")).toBe(label);
  });
});
