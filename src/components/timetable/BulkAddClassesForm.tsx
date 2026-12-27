"use client";

import { useRef, useState, useTransition } from "react";
import { Download, Upload } from "lucide-react";
import {
  importBulkClassesAction,
  previewBulkClassesAction,
  type BulkPreviewResult,
} from "@/lib/actions/timetable-bulk";
import { bulkTemplateCsv } from "@/lib/timetable/bulk-classes-template";
import Button from "@/components/ui/Button";
import Alert from "@/components/ui/Alert";
import Badge from "@/components/ui/Badge";
import type { BulkRowPreview } from "@/lib/timetable/bulk-classes";

const STATUS: Record<
  BulkRowPreview["status"],
  { label: string; variant: "success" | "warning" | "danger" }
> = {
  new: { label: "New", variant: "success" },
  exists: { label: "Already added", variant: "warning" },
  error: { label: "Error", variant: "danger" },
};

export default function BulkAddClassesForm({
  exampleCourse,
  onDone,
}: {
  exampleCourse?: { course: string; batch: string };
  onDone: () => void;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [updateExisting, setUpdateExisting] = useState(false);
  const [preview, setPreview] = useState<BulkPreviewResult | null>(null);
  const [done, setDone] = useState<{ success: boolean; message: string } | null>(null);
  const [isPending, startTransition] = useTransition();

  function downloadTemplate() {
    const blob = new Blob([bulkTemplateCsv(exampleCourse)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "timetable-bulk-classes-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  }

  function formData(): FormData {
    const fd = new FormData();
    if (file) fd.set("file", file);
    fd.set("updateExisting", String(updateExisting));
    return fd;
  }

  function handleFile(e: React.ChangeEvent<HTMLInputElement>) {
    const chosen = e.target.files?.[0] ?? null;
    setFile(chosen);
    setPreview(null);
    setDone(null);
    if (!chosen) return;
    const fd = new FormData();
    fd.set("file", chosen);
    startTransition(async () => {
      setPreview(await previewBulkClassesAction(fd));
    });
  }

  function handleImport() {
    setDone(null);
    startTransition(async () => {
      const res = await importBulkClassesAction(formData());
      setDone({ success: res.success, message: res.message });
      if (res.success) {
        setPreview({ success: true, message: res.message, rows: res.rows });
        setFile(null);
        if (fileInputRef.current) fileInputRef.current.value = "";
      }
    });
  }

  const rows = preview?.rows ?? [];
  const willAdd = rows.filter((r) => r.status === "new").length;
  const existing = rows.filter((r) => r.status === "exists").length;
  const willSave = willAdd + (updateExisting ? existing : 0);

  return (
    <div className="space-y-4 rounded-sm border border-gold-500/30 bg-gold-500/5 p-5">
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-ink-900">Bulk add classes from a file</p>
        <button
          type="button"
          onClick={onDone}
          className="text-xs font-medium text-ink-900/50 hover:text-ink-900"
        >
          Close
        </button>
      </div>

      <div className="space-y-1 text-xs text-ink-900/60">
        <p>
          One row per class. Columns: <strong>course</strong> (code or full name),{" "}
          <strong>batch</strong> (name, or blank for all batches), <strong>date</strong> (YYYY-MM-DD
          or DD/MM/YYYY), <strong>start_time</strong> (19:00 or 7:00 PM), <strong>end_time</strong>{" "}
          or <strong>duration_minutes</strong>, <strong>topic</strong>,{" "}
          <strong>meeting_link</strong>, and optional recording_url, location, is_exam (yes/no).
        </p>
        <p>
          Faculty comes from the course, as it does for every class. A class with the same course,
          batch, date and start time as one already in the timetable is never added twice.
        </p>
      </div>

      <button
        type="button"
        onClick={downloadTemplate}
        className="flex items-center gap-1.5 text-xs font-medium text-gold-600 hover:underline"
      >
        <Download size={13} aria-hidden="true" />
        Download the template (CSV)
      </button>

      <div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".csv,.xlsx"
          onChange={handleFile}
          className="hidden"
          id="bulk-classes-file"
        />
        <label
          htmlFor="bulk-classes-file"
          className="flex cursor-pointer items-center justify-center gap-2 rounded-sm border-2 border-dashed border-ink-900/15 bg-white px-4 py-6 text-sm text-ink-900/60 transition-colors hover:border-gold-500/40 hover:bg-gold-500/5"
        >
          <Upload size={16} aria-hidden="true" />
          {file ? `Selected: ${file.name}` : "Choose a .csv or .xlsx file"}
        </label>
      </div>

      {isPending && !preview && <p className="text-xs text-ink-900/50">Reading the file…</p>}
      {preview && !preview.success && <Alert variant="error">{preview.message}</Alert>}
      {done && <Alert variant={done.success ? "success" : "error"}>{done.message}</Alert>}

      {preview?.success && rows.length > 0 && (
        <>
          {!done && <p className="text-xs text-ink-900/60">{preview.message}</p>}
          <div className="overflow-x-auto rounded-sm border border-ink-900/10 bg-white">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-ink-900/8 border-b text-ink-900/40">
                  <th className="px-3 py-2 font-medium">Row</th>
                  <th className="px-3 py-2 font-medium">Class</th>
                  <th className="px-3 py-2 font-medium">When</th>
                  <th className="px-3 py-2 font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="divide-ink-900/8 divide-y">
                {rows.map((r) => (
                  <tr key={r.row} className="align-top">
                    <td className="px-3 py-2 text-ink-900/50">{r.row}</td>
                    <td className="px-3 py-2">
                      <p className="font-medium text-ink-900">{r.topic || "(no topic)"}</p>
                      <p className="text-ink-900/50">
                        {r.courseLabel} · {r.batchLabel}
                      </p>
                      {r.meetingLink && (
                        <p className="max-w-xs truncate text-ink-900/40">{r.meetingLink}</p>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-ink-900/70">
                      {r.date}
                      <br />
                      {r.startTime}
                      {r.endTime ? ` – ${r.endTime}` : ""}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant={STATUS[r.status].variant}>{STATUS[r.status].label}</Badge>
                      {r.errors.map((err) => (
                        <p key={err} className="mt-1 text-signal-error">
                          {err}
                        </p>
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {!done && (
            <>
              {existing > 0 && (
                <label className="flex items-center gap-2 text-sm text-ink-800">
                  <input
                    type="checkbox"
                    checked={updateExisting}
                    onChange={(e) => setUpdateExisting(e.target.checked)}
                    className="h-4 w-4 rounded-sm border-ink-900/25 text-gold-500 focus:ring-gold-500"
                  />
                  Update the {existing} class{existing === 1 ? "" : "es"} already in the timetable
                  with this file&apos;s details (topic, time, link)
                </label>
              )}
              <Button
                type="button"
                onClick={handleImport}
                isLoading={isPending}
                disabled={willSave === 0 || !file}
                className="sm:w-auto sm:px-8"
              >
                {willSave === 0
                  ? "Nothing to add"
                  : `Add ${willSave} class${willSave === 1 ? "" : "es"} to the timetable`}
              </Button>
            </>
          )}
        </>
      )}
    </div>
  );
}
