import { describe, expect, it } from "vitest";
import { toUserAttachmentImageSrc } from "./user-attachment-images";

describe("toUserAttachmentImageSrc", () => {
  it("reads a photo sent from the phone from its Cloud thread, which the project's attachment folder never holds", () => {
    // Before: /api/v1/projects/proj_a/attachments/content?path=%2F… — refused, so the Mac showed a chip with no thumbnail.
    expect(
      toUserAttachmentImageSrc(
        "/home/cloudroom-agent/.cloudroom/attachments/photo.jpg",
        "proj_a",
        "thr_a",
      ),
    ).toBe(
      "/api/v1/threads/thr_a/host-files/content?path=%2Fhome%2Fcloudroom-agent%2F.cloudroom%2Fattachments%2Fphoto.jpg",
    );
  });

  it("keeps a picked file's project attachment path, and a Mac path, on the Mac", () => {
    expect(toUserAttachmentImageSrc("abc/photo.png", "proj_a", "thr_a")).toBe(
      "/api/v1/projects/proj_a/attachments/content?path=abc%2Fphoto.png",
    );
    // A Cloud thread's file route reads its sandbox, which never has a file from the Mac's attachment folder.
    expect(
      toUserAttachmentImageSrc(
        "/Users/me/data/attachments/a.png",
        "proj_a",
        "thr_a",
      ),
    ).toBe(
      "/api/v1/projects/proj_a/attachments/content?path=%2FUsers%2Fme%2Fdata%2Fattachments%2Fa.png",
    );
  });
});
