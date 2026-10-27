// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PasswordConfirmModal } from "../PasswordConfirmModal";

// The server's CSRF gate fires on every non-GET /api route, verify-password
// included. This modal used to omit X-Requested-With, so every step-up prompt
// in the app 403'd before the password was even checked.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("PasswordConfirmModal", () => {
  test("sends the CSRF header and confirms after a successful verification", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const onConfirmed = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <PasswordConfirmModal
        open
        onOpenChange={onOpenChange}
        title="Confirm permanent delete"
        onConfirmed={onConfirmed}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText("Enter your password"), {
      target: { value: "secret" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/auth/verify-password");
    expect(init.headers).toEqual(
      expect.objectContaining({ "X-Requested-With": "XMLHttpRequest" }),
    );
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledTimes(1));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
