// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import BomManager from "../bom-manager";

// The list card's "Duplicate BOM" action opens the duplicate dialog — same field
// set as the import wizard's details step, prefilled from the source — and POSTs
// to /boms/:id/duplicate: a completely separate BOM (own lineage root), NOT a
// revision. fetch is stubbed at global level (main.tsx patches it in production);
// the DB is untouched by tests.

const fetchMock = vi.fn();

const setLocationSpy = vi.fn();
vi.mock("wouter", () => ({
  useLocation: () => ["/bom", setLocationSpy],
}));

vi.mock("@workspace/api-client-react", () => ({
  useListBoms: () => ({
    data: [
      {
        id: 17,
        name: "Board A",
        description: "Off-board assembly",
        version: "v1",
        product: "Prod",
        customer: "Cust",
        cavityCount: 2,
        lineId: 3,
        machineId: 7,
        revisionLabel: null,
        isLatest: true,
        status: "active",
        itemCount: 3,
        createdAt: new Date("2026-10-01T10:00:00Z").toISOString(),
      },
    ],
    isLoading: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

function bomResponse(): Promise<Response> {
  return Promise.resolve(
    new Response(JSON.stringify({ id: 99, name: "Board A (Copy)", revisionLabel: null }), { status: 201 }),
  );
}

function renderPage() {
  return render(<BomManager />);
}

function openDuplicateDialog() {
  const trigger = screen.getByText(/More actions for Board A/).closest("button") as HTMLElement;
  // Radix dropdowns open on pointerdown, not click
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.pointerUp(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("BOM manager — Duplicate BOM (separate copy, full field set)", () => {
  test("opens prefilled from the source and POSTs every field to /boms/:id/duplicate", async () => {
    fetchMock.mockClear();
    fetchMock.mockImplementation((_url: string | Request, init?: RequestInit) => {
      const url = String(_url);
      if (init?.method === "POST" && url.includes("/api/boms/17/duplicate")) return bomResponse();
      if (url.includes("/api/lines")) {
        return Promise.resolve(new Response(JSON.stringify({ lines: [{ id: 3, name: "LN1", machines: [{ id: 7, value: "MCH1" }] }] }), { status: 200 }));
      }
      return Promise.resolve(new Response(JSON.stringify([]), { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    renderPage();
    openDuplicateDialog();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Duplicate BOM" }));

    expect(await screen.findByRole("heading", { name: "Duplicate BOM" })).toBeTruthy();
    // Prefilled from the source BOM
    expect((screen.getByLabelText(/BOM Name/) as HTMLInputElement).value).toBe("Board A (Copy)");
    expect((screen.getByLabelText(/Version/) as HTMLInputElement).value).toBe("v1");
    expect((screen.getByLabelText(/Cavity Count/) as HTMLInputElement).value).toBe("2");
    expect((screen.getByLabelText(/Description/) as HTMLTextAreaElement).value).toBe("Off-board assembly");

    fireEvent.change(screen.getByLabelText(/BOM Name/), { target: { value: "Board B standalone" } });
    fireEvent.change(screen.getByLabelText(/Version/), { target: { value: "v2" } });
    fireEvent.change(screen.getByLabelText(/Cavity Count/), { target: { value: "4" } });
    fireEvent.select(screen.getByLabelText(/Line Number/), { target: { value: "3" } });
    fireEvent.select(screen.getByLabelText(/Machine/), { target: { value: "7" } });
    fireEvent.click(screen.getByText("Create Copy"));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([url, init]) => String(url).includes("/api/boms/17/duplicate") && init?.method === "POST",
      );
      expect(call).toBeTruthy();
      const payload = JSON.parse(String((call as unknown as [string, RequestInit])[1]!.body));
      expect(payload).toMatchObject({
        name: "Board B standalone",
        version: "v2",
        product: "Prod",
        customer: "Cust",
        cavityCount: 4,
        lineId: "3",
        machineId: "7",
        description: "Off-board assembly",
        // No sourceBomId / revisionLabel: this is NOT a revision
      });
      expect(payload.sourceBomId).toBeUndefined();
    });
    await waitFor(() => {
      expect(setLocationSpy).toHaveBeenCalledWith("/bom/99?mode=edit");
    });
  });

  test("requires a name before any request goes out", async () => {
    fetchMock.mockClear(); // the previous test's POST lives in history
    fetchMock.mockImplementation(() => Promise.resolve(new Response(JSON.stringify([]), { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);

    renderPage();
    openDuplicateDialog();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Duplicate BOM" }));
    const nameInput = (await screen.findByLabelText(/BOM Name/)) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "" } }); // clear the prefilled name
    fireEvent.click(screen.getByText("Create Copy"));

    // still open (blocked client-side), and nothing was sent to the server
    expect(screen.getByLabelText(/BOM Name/)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/api/boms/17/duplicate"))).toBe(false);
  });
});
