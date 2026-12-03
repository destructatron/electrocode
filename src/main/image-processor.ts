/**
 * Image preparation for the `read` tool.
 *
 * Without a processor, `read` passes only images that are already in a format
 * providers take inline and already inside the defaults (2000×2000, 4.5 MB of
 * base64), and reports anything larger as unreadable. With one, an oversized
 * screenshot is shrunk and a BMP is converted instead, which is what makes the
 * vision-capable local models useful on real captures.
 *
 * pi-durable ships the processor: Photon (Rust compiled to WebAssembly) in a
 * worker thread that starts on the first image and exits after 30 seconds
 * idle, so nothing is loaded at startup and a 12-megapixel photo doesn't block
 * the main process for the second or two it takes. If the worker can't start,
 * the library falls back to preparing on the calling thread.
 */
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";

export type ImageProcessor = Awaited<ReturnType<typeof createNodePhotonImages>>;

/** The processor, or undefined to leave `read` with its no-processor behaviour. */
export async function createImageProcessor(): Promise<ImageProcessor | undefined> {
  try {
    return await createNodePhotonImages();
  } catch (error) {
    console.error("[electrocode] no image processor: read will refuse large images and BMP files", error);
    return undefined;
  }
}
