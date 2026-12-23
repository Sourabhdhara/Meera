import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { BaseTool } from "../base";
import { indexLocalFolders, localDeepResearch } from "../../local_rag";
import { callOllamaText } from "../../offline_ai";
import { callExtLlmText, isExtLlmConfigured } from "../../ext_llm";

export class ReadFileTool extends BaseTool {
  name = "read_file";
  description = "Reads text contents from a local file safely. Supports path shortcuts like '~/Desktop'. Optionally specify start_line and end_line for surgical code reading.";

  async run(args: { path: string; max_characters?: number; start_line?: number; end_line?: number }) {
    const res = await this.files.readText(args.path, args.max_characters, args.start_line, args.end_line);
    if (!res.ok) this.fail(res.error || "Read failed");
    return { result: res.content, path: res.path, total_lines: res.totalLines, truncated: res.truncated };
  }
}

export class EditFileTool extends BaseTool {
  name = "edit_file";
  description = "Surgically edits a file by finding an exact target snippet and replacing it with the replacement snippet. Guarantees safety without rewriting the entire file.";

  async run(args: { path: string; target: string; replacement: string }) {
    const res = await this.files.editFileContent(args.path, args.target, args.replacement);
    if (!res.ok) this.fail(res.error || "Edit failed");
    return { result: `Successfully replaced ${res.replacements} occurrence(s) in '${args.path}'.`, path: res.path };
  }
}

export class SearchCodebaseTool extends BaseTool {
  name = "search_codebase";
  description = "Searches for text, function names, variables, or error strings across all source files in a directory (like ripgrep/grep), returning matching files and line numbers.";

  async run(args: { query: string; search_directory?: string; max_results?: number }) {
    const res = await this.files.searchCodebase(args.query, args.search_directory || ".", args.max_results || 30);
    if (!res.ok) this.fail(res.error || "Codebase search failed");
    return { matches: res.matches, total_matches: res.count };
  }
}

export class WriteFileTool extends BaseTool {
  name = "write_file";
  description = "Writes text content to a local file, creating parent directories automatically.";

  async run(args: { path: string; content: string }) {
    const res = await this.files.writeText(args.path, args.content);
    if (!res.ok) this.fail(res.error || "Write failed");
    return { result: res.result, path: res.path };
  }
}

export class AppendFileTool extends BaseTool {
  name = "append_to_file";
  description = "Appends a note or text to a file with an automatic timestamp (great for logs or notes).";

  async run(args: { path: string; content: string }) {
    const res = await this.files.appendText(args.path, args.content, true);
    if (!res.ok) this.fail(res.error || "Append failed");
    return { result: res.result, path: res.path };
  }
}

export class ListFolderTool extends BaseTool {
  name = "list_folder";
  description = "Lists files and subdirectories in a directory with file sizes and modified dates.";

  async run(args: { folder_path?: string }) {
    const res = await this.files.listDir(args?.folder_path || "~/Desktop");
    if (!res.ok) this.fail(res.error || "Folder listing failed");
    return { result: res.entries, count: res.count, directory: res.directory };
  }
}

export class SearchFilesTool extends BaseTool {
  name = "search_files";
  description = "Searches for files and folders matching a name, pattern, or close spelling recursively, automatically checking user folders (Desktop, Downloads, Documents, Videos, Pictures, Music, OneDrive) first before broader directories.";

  async run(args: { filename_query: string; search_directory?: string }) {
    const res = await this.files.search(args.filename_query, args.search_directory || "~");
    return { result: res.matches, count: res.count, ...(res.note ? { note: res.note } : {}) };
  }
}

export class RecycleFileTool extends BaseTool {
  name = "recycle_file";
  description = "Safely moves a file or folder to the Windows Recycle Bin (never permanently deletes).";

  async run(args: { path: string }) {
    const res = await this.files.safeDelete(args.path);
    if (!res.ok) this.fail(res.error || "Delete failed");
    return { result: res.result };
  }
}

export class WriteToNotepadTool extends BaseTool {
  name = "write_to_notepad";
  description = "Writes or replaces text in Notepad and opens it immediately on screen (ideal for writing out conversation transcripts, notes, code, or logs).";

  async run(args: { content: string; title?: string }) {
    const res = this.files.writeToNotepad(args.content, args.title);
    return { result: res.result, path: res.path };
  }
}

export class ReadDocumentTool extends BaseTool {
  name = "read_document";
  description = "Extracts and reads full text content from documents, digital or scanned PDFs (.pdf), Word documents (.docx), PowerPoint presentations (.pptx), script/code/text files (.bat, .cmd, .ps1, .py, .js, .ts, .txt, .log, .json), or image files (.png/.jpg/.jpeg/.webp/.bmp/.tiff via OCR) safely without opening or executing them.";

  async run(args: { path: string; max_characters?: number }) {
    if (!args?.path) this.fail("File path is required.");
    const resolvedPath = this.files.resolvePath(args.path);
    const ext = (resolvedPath.split(".").pop() || "").toLowerCase();

    // 1. Any image format -> Windows Native OCR
    if (["png", "jpg", "jpeg", "bmp", "tiff", "tif", "webp"].includes(ext)) {
      const ocrRes = await this.screen.extractAllTextFromImage(resolvedPath);
      if (!ocrRes.ok) this.fail(ocrRes.error || "OCR failed on image.");
      return { result: ocrRes.text, format: ext, total_lines: ocrRes.count, source: "Windows.Media.Ocr" };
    }

    // 2. Pure Node.js parser (pdf-parse / mammoth)
    const docRes = await this.files.readDocumentText(resolvedPath, args.max_characters || 25000);

    // 3. Fallback for Scanned PDF: If PDF has no digital text stream, automatically run native PDF OCR!
    if (ext === "pdf" && (!docRes.ok || !docRes.text || docRes.text.trim().length < 15)) {
      const scannedRes = await this.screen.ocrScannedPdf(resolvedPath, 5);
      if (scannedRes.ok && scannedRes.text) {
        return {
          result: scannedRes.text,
          format: "scanned_pdf",
          source: "Windows.Data.Pdf + Windows.Media.Ocr",
          pages_processed: scannedRes.pagesProcessed
        };
      }
    }

    // 4. Fallback for image-only PowerPoint (.pptx): OCR embedded slide images in slide order.
    if (ext === "pptx" && (!docRes.ok || !docRes.text || docRes.text.trim().length < 20)) {
      const tmpDir = path.join(os.tmpdir(), `meera-pptx-ocr-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      try {
        const slideImages = await this.files.extractPptxSlideImages(resolvedPath, tmpDir, 12);
        if (slideImages.length > 0) {
          const ocrRes = await this.screen.ocrImages(slideImages);
          if (ocrRes.ok && ocrRes.text) {
            const maxChars = args.max_characters || 25000;
            const outText = ocrRes.text.length > maxChars
              ? ocrRes.text.slice(0, maxChars) + "\n...[truncated]"
              : ocrRes.text;
            return {
              result: outText,
              format: "image_pptx",
              source: "Windows.Media.Ocr",
              pages_processed: ocrRes.pagesProcessed
            };
          }
        }
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    }

    if (!docRes.ok) this.fail(docRes.error || "Document reading failed.");
    return { result: docRes.text, format: docRes.format, pages: docRes.pages };
  }
}

export class IndexLocalFolderTool extends BaseTool {
  name = "index_local_folder";
  description = "Indexes local folders (PDF, DOCX, PPTX, TXT, MD, code, CSV, JSON) incrementally into a pure-Node SQLite FTS4 BM25 database for fast offline Deep-Research RAG.";

  async run(args?: { folder_path?: string; max_files?: number }) {
    const folders = args?.folder_path ? [args.folder_path] : ["~/Documents", "~/Desktop", "~/Downloads"];
    const res = await indexLocalFolders(folders, args?.max_files || 150);
    if (!res.ok) this.fail(res.errors[0] || "Local folder indexing failed.");
    return {
      result: `Indexed ${res.files_indexed} updated file(s) (${res.chunks_indexed} chunks); ${res.files_skipped_unchanged} unchanged skipped across ${res.folders_scanned.join(", ")}.`,
      ...res
    };
  }
}

export class LocalDeepResearchTool extends BaseTool {
  name = "local_deep_research";
  description = "Performs multi-hop SQLite FTS4 BM25 deep research over indexed local documents (Desktop, Documents, Downloads, or a given folder) and returns ranked excerpts with exact file citations — 100% pure JS & offline.";

  async run(args: { query: string; folder_path?: string; top_k?: number }) {
    if (!args?.query || !String(args.query).trim()) {
      this.fail("query is required for local_deep_research.");
    }
    const res = await localDeepResearch(args.query, {
      folderPath: args.folder_path,
      topK: args.top_k || 6,
      autoIndexIfEmpty: true,
      synthesize: async (prompt) => {
        if (isExtLlmConfigured()) {
          const g = await callExtLlmText({ prompt, timeoutMs: 12000 }).catch(() => null);
          if (g) return g;
        }
        return callOllamaText({ prompt, timeoutMs: 25000 }).catch(() => null);
      }
    });
    if (!res.ok) this.fail(res.error || "Local deep research failed.");
    return {
      result: res.answer
        ? res.answer
        : (res.passages.length > 0
            ? res.passages.map((p, i) => `[${i + 1}] ${p.file} (${p.path}): ${p.snippet}`).join("\n")
            : `No matching local documents found for '${args.query}' (indexed docs: ${res.indexed_docs_total}).`),
      ...res
    };
  }
}

