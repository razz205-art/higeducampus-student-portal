"use server";

import { revalidatePath } from "next/cache";
import { auth } from "@/lib/auth/auth";
import { prisma } from "@/lib/db/prisma";
import {
  planBulkClasses,
  readBulkFile,
  saveBulkClasses,
  type BulkRowPreview,
} from "@/lib/timetable/bulk-classes";

export interface BulkPreviewResult {
  success: boolean;
  message: string;
  rows: BulkRowPreview[];
}

export interface BulkImportResult extends BulkPreviewResult {
  created?: number;
  updated?: number;
  skipped?: number;
}

function isAdmin(role: string | undefined): boolean {
  return role === "ACADEMIC_ADMIN" || role === "SUPER_ADMIN";
}

// Strip server-only fields before sending rows to the browser.
function toPreview(r: BulkRowPreview): BulkRowPreview {
  return {
    row: r.row,
    courseLabel: r.courseLabel,
    batchLabel: r.batchLabel,
    date: r.date,
    startTime: r.startTime,
    endTime: r.endTime,
    topic: r.topic,
    meetingLink: r.meetingLink,
    status: r.status,
    errors: r.errors,
  };
}

async function planFromForm(formData: FormData) {
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) return { error: "Choose a file first." };
  if (file.size > 2 * 1024 * 1024) return { error: "Files are limited to 2 MB." };
  try {
    const cells = await readBulkFile(file);
    return await planBulkClasses(cells);
  } catch (e) {
    return {
      error:
        e instanceof Error && e.message.startsWith("Upload")
          ? e.message
          : "Couldn't read that file. Make sure it's a valid CSV or Excel (.xlsx) file.",
    };
  }
}

/** Step 1: read the file and show what would happen. Writes nothing. */
export async function previewBulkClassesAction(formData: FormData): Promise<BulkPreviewResult> {
  const session = await auth();
  if (!session?.user) return { success: false, message: "You must be signed in.", rows: [] };
  if (!isAdmin(session.user.role)) {
    return {
      success: false,
      message: "You don't have permission to edit the timetable.",
      rows: [],
    };
  }

  const plan = await planFromForm(formData);
  if ("error" in plan) return { success: false, message: plan.error, rows: [] };

  const counts = { new: 0, exists: 0, error: 0 };
  for (const r of plan.rows) counts[r.status] += 1;
  return {
    success: true,
    message: `${counts.new} new, ${counts.exists} already in the timetable, ${counts.error} with errors.`,
    rows: plan.rows.map(toPreview),
  };
}

/**
 * Step 2: re-read the same file on the server (the browser's preview is
 * never trusted), then save every valid row. Rows with errors are skipped;
 * classes already in the timetable are skipped unless updateExisting is set.
 */
export async function importBulkClassesAction(formData: FormData): Promise<BulkImportResult> {
  const session = await auth();
  if (!session?.user) return { success: false, message: "You must be signed in.", rows: [] };
  if (!isAdmin(session.user.role)) {
    return {
      success: false,
      message: "You don't have permission to edit the timetable.",
      rows: [],
    };
  }

  const plan = await planFromForm(formData);
  if ("error" in plan) return { success: false, message: plan.error, rows: [] };

  const updateExisting = formData.get("updateExisting") === "true";
  const result = await saveBulkClasses(plan.rows, session.user.id, updateExisting);

  await prisma.auditLog.create({
    data: {
      userId: session.user.id,
      event: "TIMETABLE_BULK_IMPORT",
      metadata: { ...result, updateExisting, rows: plan.rows.length },
    },
  });

  revalidatePath("/academic-admin/timetable");
  revalidatePath("/student/timetable");
  revalidatePath("/faculty/timetable");

  const parts = [`${result.created} added`];
  if (result.updated) parts.push(`${result.updated} updated`);
  if (result.skipped) parts.push(`${result.skipped} skipped`);
  return {
    success: true,
    message: `${parts.join(", ")}.`,
    rows: plan.rows.map(toPreview),
    ...result,
  };
}
