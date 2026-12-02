// @vitest-environment jsdom
/**
 * A video the inbox can no longer read (a product video the cache cap evicted) says so instead of a dead player.
 */
import { describe, it, expect } from "vitest";
import { render, fireEvent } from "@testing-library/react";
import { InboxVideo } from "../ChatPanel";

describe("inbox video", () => {
  it("plays while it loads, and says it is gone when it cannot be read", () => {
    const { container, queryByTestId, getByText } = render(<InboxVideo url="/api/media/s/m1?exp=1&sig=x" gone="הסרטון כבר לא זמין" />);
    const video = container.querySelector("video")!;
    expect(video).toBeTruthy();
    expect(queryByTestId("video-unavailable")).toBeNull();
    fireEvent.error(video);
    expect(container.querySelector("video")).toBeNull();
    expect(getByText("הסרטון כבר לא זמין")).toBeTruthy();
  });
});
