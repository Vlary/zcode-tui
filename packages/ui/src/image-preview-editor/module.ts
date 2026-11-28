export const imagePreviewEditorModule = {
  id: "image-preview-editor",
  // shared：非安全上下文修复把 uuid 生成收敛到 @zcode/shared 的 createLocalId。
  requires: ["ui", "shared", "ui-file-menu"],
  provides: ["image-preview-editor"],
  publicEntrypoints: [
    "index.ts",
    "contract.ts",
    "../hooks/useImageFilePreview.ts",
    "../lib/copyPreviewImage.ts",
    "../lib/imagePreviewDownload.ts",
    "../v4/ConversationImageFileMention.tsx",
  ],
} as const;
