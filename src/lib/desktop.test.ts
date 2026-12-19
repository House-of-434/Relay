import { describe, expect, it } from "vitest";
import { initialDesktopCapabilities, loadDesktopCapabilities } from "./desktop";

describe("browser capabilities", () => {
  it("reports the website defaults", async () => {
    const capabilities = initialDesktopCapabilities();
    expect(capabilities.host).toMatchObject({ platform: "other", label: "Browser", packaged: false });
    expect(capabilities.windowChrome).toBe("native");
    expect(capabilities.localComputer.available).toBe(false);
    await expect(loadDesktopCapabilities()).resolves.toEqual(capabilities);
  });
});
