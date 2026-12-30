import { useEffect, useMemo, useRef, useState } from "preact/hooks";

import { Icon, type IconName } from "./ui/Icon";

interface MarkdownEditorProps {
  value: string;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
  commitLabel?: string;
  compact?: boolean;
}

const MAX_IMAGE_BYTES = 1_500_000;
const SUPPORTED_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
]);

async function prepareImage(file: File): Promise<Blob> {
  if (file.size <= MAX_IMAGE_BYTES) return file;
  // Don't flatten animated images just to meet the storage limit.
  if (file.type === "image/gif" || file.type === "image/webp") {
    throw new Error("GIF and WebP images must be under 1.5 MB.");
  }

  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not resize the image.");
    const longest = Math.max(bitmap.width, bitmap.height);
    for (let edge = Math.min(longest, 4096); edge >= 1; edge *= 0.75) {
      canvas.width = Math.max(1, Math.round((bitmap.width * edge) / longest));
      canvas.height = Math.max(1, Math.round((bitmap.height * edge) / longest));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/webp", 0.92),
      );
      if (!blob) break;
      if (blob.size <= MAX_IMAGE_BYTES) return blob;
    }
    throw new Error("Could not shrink the image to 1.5 MB. Try cropping it.");
  } finally {
    bitmap.close();
  }
}

function readFileAsDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reader.onabort = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function imageAltText(file: File, index: number): string {
  const name = file.name?.replace(/\.[^.]+$/, "").trim();
  return name || `image-${index + 1}`;
}

function isImageFile(file: File): boolean {
  return SUPPORTED_IMAGE_TYPES.has(file.type);
}

const DATA_IMAGE_MARKDOWN_RE =
  /!\[([^\]]*)\]\((data:image\/(?:png|jpeg|gif|webp|bmp);base64,[^)]+)\)/gi;
const ATTACHMENT_MARKDOWN_RE = /!\[([^\]]*)\]\(attachment:([^)]+)\)/g;

export function MarkdownEditor({
  value,
  onChange,
  onCommit,
  onCancel,
  placeholder = "Write markdown... Paste or drop screenshots/images here.",
  className = "",
  autoFocus,
  commitLabel = "Save",
  compact,
}: MarkdownEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const attachmentsRef = useRef(new Map<string, string>());
  const attachmentIdsByDataUrlRef = useRef(new Map<string, string>());
  const nextAttachmentIdRef = useRef(1);
  const [pendingImages, setPendingImages] = useState(0);
  const [imageError, setImageError] = useState("");

  const getAttachmentId = (dataUrl: string) => {
    const existing = attachmentIdsByDataUrlRef.current.get(dataUrl);
    if (existing) return existing;

    const id = `img-${nextAttachmentIdRef.current++}`;
    attachmentsRef.current.set(id, dataUrl);
    attachmentIdsByDataUrlRef.current.set(dataUrl, id);
    return id;
  };

  const toEditorValue = (source: string) =>
    source.replace(
      DATA_IMAGE_MARKDOWN_RE,
      (_match, alt: string, dataUrl: string) => {
        const id = getAttachmentId(dataUrl);
        return `![${alt}](attachment:${id})`;
      },
    );

  const toStoredValue = (source: string) =>
    source.replace(ATTACHMENT_MARKDOWN_RE, (match, alt: string, id: string) => {
      const dataUrl = attachmentsRef.current.get(id);
      return dataUrl ? `![${alt}](${dataUrl})` : match;
    });

  const editorValue = useMemo(() => toEditorValue(value), [value]);

  const resize = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(compact ? 52 : 80, el.scrollHeight)}px`;
  };

  useEffect(() => {
    resize();
  }, [editorValue]);

  useEffect(() => {
    if (!autoFocus) return;
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(editorValue.length, editorValue.length);
    resize();
  }, [autoFocus]);

  const updateValue = (
    next: string,
    selectionStart?: number,
    selectionEnd = selectionStart,
  ) => {
    onChange(toStoredValue(next));
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el || selectionStart === undefined) return;
      el.focus();
      el.setSelectionRange(selectionStart, selectionEnd ?? selectionStart);
      resize();
    });
  };

  const insertText = (text: string, cursorOffset = text.length) => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    // Image conversion can finish after another edit or paste.
    const next = el.value.slice(0, start) + text + el.value.slice(end);
    updateValue(next, start + cursorOffset);
  };

  const wrapSelection = (before: string, after = before, fallback = "text") => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const selected = editorValue.slice(start, end) || fallback;
    const replacement = `${before}${selected}${after}`;
    const next =
      editorValue.slice(0, start) + replacement + editorValue.slice(end);
    updateValue(
      next,
      start + before.length,
      start + before.length + selected.length,
    );
  };

  const transformSelectedLines = (
    transform: (line: string, index: number) => string,
  ) => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const lineStart = editorValue.lastIndexOf("\n", start - 1) + 1;
    const lineEndIndex = editorValue.indexOf("\n", end);
    const lineEnd = lineEndIndex === -1 ? editorValue.length : lineEndIndex;
    const block = editorValue.slice(lineStart, lineEnd);
    const replacement = block.split("\n").map(transform).join("\n");
    const next =
      editorValue.slice(0, lineStart) +
      replacement +
      editorValue.slice(lineEnd);
    updateValue(next, lineStart, lineStart + replacement.length);
  };

  const insertImages = async (images: File[]) => {
    setImageError("");
    setPendingImages((count) => count + 1);
    try {
      const snippets: string[] = [];
      for (const [index, file] of images.entries()) {
        try {
          const dataUrl = await readFileAsDataUrl(await prepareImage(file));
          const id = getAttachmentId(dataUrl);
          snippets.push(`![${imageAltText(file, index)}](attachment:${id})`);
        } catch (error) {
          setImageError(
            error instanceof Error && !(error instanceof DOMException)
              ? error.message
              : "Could not read the image. Try copying it again.",
          );
        }
      }
      if (snippets.length) insertText(`${snippets.join("\n\n")}\n`);
    } finally {
      setPendingImages((count) => count - 1);
    }
  };

  const toolbarButton = (
    icon: IconName,
    title: string,
    onClick: () => void,
  ) => (
    <button
      type="button"
      class="markdown-toolbar-btn"
      aria-label={title}
      title={title}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onClick}
    >
      <Icon name={icon} size={14} />
    </button>
  );

  return (
    <div
      class={`markdown-editor ${compact ? "markdown-editor-compact" : ""} ${className}`}
    >
      <div class="markdown-toolbar" aria-label="Markdown formatting toolbar">
        {toolbarButton("bold", "Bold", () =>
          wrapSelection("**", "**", "bold text"),
        )}
        {toolbarButton("italic", "Italic", () =>
          wrapSelection("*", "*", "italic text"),
        )}
        {toolbarButton("list-unordered", "Bulleted list", () =>
          transformSelectedLines((line) =>
            line.trim() ? `- ${line.replace(/^[-*]\s+/, "")}` : "- ",
          ),
        )}
        {toolbarButton("list-ordered", "Numbered list", () =>
          transformSelectedLines((line, index) =>
            line.trim()
              ? `${index + 1}. ${line.replace(/^\d+\.\s+/, "")}`
              : `${index + 1}. `,
          ),
        )}
        {toolbarButton("checklist", "Checklist", () =>
          transformSelectedLines((line) =>
            line.trim()
              ? `- [ ] ${line.replace(/^- \[[ xX]\]\s+/, "")}`
              : "- [ ] ",
          ),
        )}
        {toolbarButton("quote", "Quote", () =>
          transformSelectedLines((line) =>
            line.trim() ? `> ${line.replace(/^>\s?/, "")}` : "> ",
          ),
        )}
        {toolbarButton("code", "Code", () => wrapSelection("`", "`", "code"))}
        {toolbarButton("link", "Link", () =>
          wrapSelection("[", "](https://)", "link text"),
        )}
      </div>
      <textarea
        ref={textareaRef}
        class="markdown-editor-textarea"
        value={editorValue}
        placeholder={placeholder}
        onInput={(e) => {
          onChange(toStoredValue((e.target as HTMLTextAreaElement).value));
          resize();
        }}
        onPaste={async (e) => {
          const files = e.clipboardData?.files;
          if (!files || files.length === 0) return;
          const imageFiles = Array.from(files).filter(isImageFile);
          if (imageFiles.length === 0) return;
          e.preventDefault();
          await insertImages(imageFiles);
        }}
        onDrop={async (e) => {
          const files = e.dataTransfer?.files;
          if (!files || files.length === 0) return;
          const imageFiles = Array.from(files).filter(isImageFile);
          if (imageFiles.length === 0) return;
          e.preventDefault();
          await insertImages(imageFiles);
        }}
        onDragOver={(e) => {
          if (
            Array.from(e.dataTransfer?.items || []).some((item) =>
              item.type.startsWith("image/"),
            )
          ) {
            e.preventDefault();
          }
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
            return;
          }
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if (!pendingImages) onCommit();
          }
        }}
      />
      {imageError && (
        <div role="alert" style={{ color: "var(--mdn-danger)" }}>
          {imageError}
        </div>
      )}
      <div class="markdown-editor-footer">
        <span class="markdown-editor-hint">
          {pendingImages ? "Adding image..." : "⌘/Ctrl+Enter to save"}
        </span>
        <div class="markdown-editor-actions">
          <button
            type="button"
            class="markdown-editor-secondary"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            class="markdown-editor-primary"
            disabled={pendingImages > 0}
            onClick={onCommit}
          >
            {commitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
