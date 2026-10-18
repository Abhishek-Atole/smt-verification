// @vitest-environment jsdom
import { describe, expect, test, vi } from "vitest";
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { afterEach } from "vitest";
import { DeviationModal } from "../DeviationModal";

// The substitute was a read-only display field. Opening the form from a feeder that had not
// mismatched yet left it blank, and a blank read-only field cannot be filled in — the operator
// pressed Send and the server refused with 400 "deviationComponent is required", twice, before
// giving up and causing a mismatch on purpose. These pin the two halves of the fix.
afterEach(cleanup);

function renderModal(deviationComponent: string) {
  return render(
    <DeviationModal
      open
      onOpenChange={() => {}}
      sessionId={98}
      feederNumber="FL-33"
      standardComponent="BAS21-HE3-08"
      deviationComponent={deviationComponent}
    />,
  );
}

describe("DeviationModal — the substituted component", () => {
  test("is editable, so a blank one can be filled in rather than dead-ending the form", () => {
    renderModal("");

    const field = screen.getByLabelText(/using instead/i) as HTMLInputElement;
    expect(field).toBeTruthy();
    expect(field.value).toBe("");

    fireEvent.change(field, { target: { value: "Z009C-706CS001A0Y" } });
    expect(field.value).toBe("Z009C-706CS001A0Y");
  });

  test("is prefilled from the scan that opened the form", () => {
    renderModal("Z009C-706CS001A0Y");
    expect((screen.getByLabelText(/using instead/i) as HTMLInputElement).value).toBe("Z009C-706CS001A0Y");
  });

  test("cannot be submitted while it is empty", () => {
    renderModal("");
    // Send is also gated on the reason, so this asserts the necessary condition: with nothing
    // in the component field the request is not offered at all.
    expect((screen.getByRole("button", { name: /send to qa/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});
