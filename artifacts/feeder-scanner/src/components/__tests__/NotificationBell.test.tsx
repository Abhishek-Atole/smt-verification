// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NotificationBell } from "../NotificationBell";
import type { FeedRow } from "../NotificationBell";

// The clear flow: "Clear all" hides the loaded rows for this device (localStorage)
// and marks any unread rows seen on the server — the badge empties, the panel
// shows its empty state, and the dismissal must survive a remount (fresh fetch).
// The server feed itself is mocked at fetch level; nothing here needs a DB.

function row(id: number, seen: boolean): FeedRow {
  return {
    id,
    type: "warning",
    message: `Notification ${id}`,
    detail: null,
    eventClass: null,
    createdAt: new Date().toISOString(),
    seen,
  };
}

function seenResponse(marked: number): Promise<Response> {
  return Promise.resolve(new Response(JSON.stringify({ marked }), { status: 200 }));
}

let feedResponse: (init: unknown) => Promise<Response>;

let fetchMock: ReturnType<typeof vi.fn>;

function installFeed(rows: FeedRow[]) {
  feedResponse = () =>
    Promise.resolve(new Response(JSON.stringify({ notifications: rows }), { status: 200 }));
  fetchMock = vi.fn((url: string, init?: RequestInit) =>
    String(url).includes("/api/notifications/seen") ? seenResponse(2) : feedResponse(init),
  );
  vi.stubGlobal("fetch", fetchMock);
}

function renderBell() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <NotificationBell />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  installFeed([row(3, true), row(1, false), row(2, false)]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("NotificationBell clear button", () => {
  test("badge counts only unread rows", async () => {
    renderBell();
    await waitFor(() => expect(screen.getByLabelText("Notifications (2 unread)")).toBeTruthy());
  });

  test("Clear all empties the panel and marks unread rows seen server-side", async () => {
    renderBell();
    fireEvent.click(await screen.findByLabelText("Notifications (2 unread)"));

    expect(await screen.findByText("Notification 1")).toBeTruthy();
    expect(screen.getByText("2 unread")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Clear all/i }));

    await waitFor(() => expect(screen.queryByText("Notification 2")).toBeNull());
    await waitFor(() => expect(screen.queryByText("Notification 3")).toBeNull());
    expect(screen.getByText("No notifications")).toBeTruthy();

    // Opening the panel AND clearing both stamp the unread rows on the server; the
    // latest stamp is the clear's own batch (the panel's visible unread rows).
    const seenCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes("/api/notifications/seen"));
    expect(seenCalls.length).toBeGreaterThan(0);
    expect(JSON.parse(String(seenCalls.at(-1)?.[1]?.body)).ids).toEqual([1, 2]);
  });

  test("a clear survives a refetch/remount — hidden rows stay hidden until new ones arrive", async () => {
    const first = renderBell();
    fireEvent.click(await screen.findByLabelText("Notifications (2 unread)"));
    fireEvent.click(await screen.findByRole("button", { name: /Clear all/i }));
    await waitFor(() => expect(screen.getByText("No notifications")).toBeTruthy());
    first.unmount();

    // Remount with the same feed rows: cleared ids are still dismissed.
    renderBell();
    fireEvent.click(await screen.findByLabelText("Notifications"));
    expect(await screen.findByText("No notifications")).toBeTruthy();
    expect(screen.queryByText("Notification 1")).toBeNull();
  });

  test("rows that arrive after the clear still show up", async () => {
    const first = renderBell();
    fireEvent.click(await screen.findByLabelText("Notifications (2 unread)"));
    fireEvent.click(await screen.findByRole("button", { name: /Clear all/i }));
    await waitFor(() => expect(screen.getByText("No notifications")).toBeTruthy());
    first.unmount();

    installFeed([row(9, false), row(1, true), row(2, true)]);
    renderBell();
    fireEvent.click(await screen.findByLabelText("Notifications (1 unread)"));
    expect(await screen.findByText("Notification 9")).toBeTruthy();
    expect(screen.queryByText("Notification 1")).toBeNull();
  });
});
