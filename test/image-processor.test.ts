/**
 * The image processor wired into the `read` tool (test/image-processor.test.ts).
 *
 * Fixtures are synthesized rather than stored: a 24-bit BMP is a header and a
 * pixel array, and BMP is exactly the case the processor exists for — providers
 * don't take it inline, so it has to become a PNG.
 */
import { describe, expect, it } from "vitest";
import { createImageProcessor } from "../src/main/image-processor.js";

/** An uncompressed 24-bit BMP of `width`×`height`, pixels all red. */
function bitmap(width: number, height: number): Uint8Array {
  const rowBytes = Math.ceil((width * 3) / 4) * 4;
  const pixels = rowBytes * height;
  const bytes = new Uint8Array(54 + pixels);
  const view = new DataView(bytes.buffer);
  bytes.set([0x42, 0x4d], 0); // "BM"
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, 54, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, pixels, true);
  for (let row = 0; row < height; row++) {
    const start = 54 + row * rowBytes;
    for (let column = 0; column < width; column++) {
      bytes[start + column * 3] = 0; // blue
      bytes[start + column * 3 + 1] = 0; // green
      bytes[start + column * 3 + 2] = 255; // red
    }
  }
  return bytes;
}

const LIMITS = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024 };

describe("createImageProcessor", () => {
  it("builds a processor", async () => {
    expect(await createImageProcessor()).toBeTruthy();
  }, 60_000);

  it("converts a BMP to PNG and shrinks it to the limits", async () => {
    const processor = await createImageProcessor();
    expect(processor).toBeTruthy();
    const prepared = await processor!.prepare(bitmap(2400, 10), "image/bmp", LIMITS);
    expect(prepared).toBeTruthy();
    expect(prepared!.mimeType).toBe("image/png");
    expect(prepared!.resized?.from).toEqual({ width: 2400, height: 10 });
    expect(prepared!.resized!.to.width).toBeLessThanOrEqual(LIMITS.maxWidth);
    expect(prepared!.data.length).toBeGreaterThan(0);
  }, 120_000);

  it("passes a format and size the provider already takes untouched", async () => {
    const processor = await createImageProcessor();
    expect(processor).toBeTruthy();
    // Feed back a PNG the processor produced at a size inside the limits.
    const big = await processor!.prepare(bitmap(900, 6), "image/bmp", LIMITS);
    expect(big).toBeTruthy();
    const png = Uint8Array.from(atob(big!.data), (char) => char.charCodeAt(0));
    const again = await processor!.prepare(png, big!.mimeType, LIMITS);
    expect(again).toBeTruthy();
    expect(again!.mimeType).toBe("image/png");
    expect(again!.resized).toBeUndefined();
  }, 120_000);
});
