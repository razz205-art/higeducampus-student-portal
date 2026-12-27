import ExcelJS from "exceljs";
import { prisma } from "@/lib/db/prisma";
import { parseCsv } from "@/lib/utils/csv";
import { formatISODate, parseISODate } from "@/lib/utils/date";
import { BULK_COLUMNS } from "@/lib/timetable/bulk-classes-template";

/**
 * Bulk import of one-time classes from a CSV or Excel file (Timetable
 * Management > "Bulk add classes"). Each row becomes a one-time
 * TimetableSlot, exactly like a class added with the "Add a class" form
 * with a date filled in. Faculty is not a column: it comes from the course,
 * the same way the timetable shows it everywhere else.
 *
 * Rows are matched on (course, batch, date, start time), the same key the
 * integrations API uses, so re-uploading a file never makes duplicates.
 */

export const MAX_BULK_ROWS = 200;

type Column = (typeof BULK_COLUMNS)[number];

// Accept a few natural header spellings ("Start time", "Zoom link", ...).
const HEADER_ALIASES: Record<string, Column> = {
  course: "course",
  course_code: "course",
  course_name: "course",
  batch: "batch",
  batch_name: "batch",
  date: "date",
  class_date: "date",
  start: "start_time",
  start_time: "start_time",
  time: "start_time",
  end: "end_time",
  end_time: "end_time",
  duration: "duration_minutes",
  duration_minutes: "duration_minutes",
  duration_mins: "duration_minutes",
  minutes: "duration_minutes",
  topic: "topic",
  title: "topic",
  session_title: "topic",
  meeting_link: "meeting_link",
  zoom_link: "meeting_link",
  link: "meeting_link",
  meeting_url: "meeting_link",
  recording_url: "recording_url",
  recording_link: "recording_url",
  location: "location",
  room: "location",
  is_exam: "is_exam",
  exam: "is_exam",
};

function normaliseHeader(h: string): Column | null {
  const key = h
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  return HEADER_ALIASES[key] ?? null;
}

/** A raw cell as read from the file: text for CSV, richer values from Excel. */
type RawCell = string | number | boolean | Date | null;

export interface BulkRowPreview {
  row: number; // 1-based line number in the file, header = 1
  courseLabel: string;
  batchLabel: string;
  date: string;
  startTime: string;
  endTime: string;
  topic: string;
  meetingLink: string;
  status: "new" | "exists" | "error";
  errors: string[];
}

export interface PlannedRow extends BulkRowPreview {
  courseId?: string;
  batchId?: string | null;
  data?: {
    specificDate: Date;
    dayOfWeek: number;
    startTime: string;
    endTime: string;
    topic: string | null;
    meetingLink: string | null;
    recordingUrl: string | null;
    location: string | null;
    isExam: boolean;
  };
  existingId?: string | null;
}

// ---------- reading the file ----------

function excelCellToRaw(value: ExcelJS.CellValue): RawCell {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "object") {
    if ("hyperlink" in value && typeof value.hyperlink === "string") return value.hyperlink;
    if ("richText" in value && Array.isArray(value.richText)) {
      return value.richText.map((r) => r.text).join("");
    }
    if ("result" in value) return excelCellToRaw(value.result as ExcelJS.CellValue);
    if ("text" in value && typeof value.text === "string") return value.text;
  }
  return String(value);
}

export async function readBulkFile(file: File): Promise<RawCell[][]> {
  const name = file.name.toLowerCase();
  if (name.endsWith(".csv")) {
    const text = (await file.text()).replace(/^\uFEFF/, "");
    return parseCsv(text);
  }
  if (name.endsWith(".xlsx")) {
    const buffer = Buffer.from(await file.arrayBuffer());
    const workbook = new ExcelJS.Workbook();
    // Same Buffer type bridge as the bulk student import.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await workbook.xlsx.load(buffer as any);
    const sheet = workbook.worksheets[0];
    const rows: RawCell[][] = [];
    sheet?.eachRow({ includeEmpty: false }, (row) => {
      const values = (row.values as ExcelJS.CellValue[]).slice(1);
      rows.push(values.map(excelCellToRaw));
    });
    return rows;
  }
  throw new Error("Upload a .csv or .xlsx file.");
}

// ---------- parsing cells ----------

function text(cell: RawCell | undefined): string {
  if (cell === null || cell === undefined) return "";
  if (cell instanceof Date) return cell.toISOString();
  return String(cell).trim();
}

function parseDateCell(cell: RawCell | undefined): string | null {
  if (cell instanceof Date) return formatISODate(cell);
  const s = text(cell);
  if (!s) return null;
  let y: number, m: number, d: number;
  let match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else if ((match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s))) {
    // Day first (DD/MM/YYYY), as written in India.
    [d, m, y] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else {
    return null;
  }
  const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const parsed = parseISODate(iso);
  return !Number.isNaN(parsed.getTime()) && formatISODate(parsed) === iso ? iso : null;
}

function parseTimeCell(cell: RawCell | undefined): string | null {
  // Excel stores a time-only cell as a Date on 1899-12-30 in UTC.
  if (cell instanceof Date) {
    return `${String(cell.getUTCHours()).padStart(2, "0")}:${String(cell.getUTCMinutes()).padStart(2, "0")}`;
  }
  // A bare fraction of a day (e.g. 0.791666 = 19:00).
  if (typeof cell === "number" && cell >= 0 && cell < 1) {
    const total = Math.round(cell * 24 * 60);
    return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
  }
  const s = text(cell).toLowerCase().replace(/\s+/g, " ");
  if (!s) return null;
  const match = /^(\d{1,2})(?::|\.)?(\d{2})?(?::\d{2})? ?(am|pm)?$/.exec(s);
  if (!match) return null;
  let h = Number(match[1]);
  const min = Number(match[2] ?? "0");
  const period = match[3];
  if (period) {
    if (h < 1 || h > 12) return null;
    if (period === "pm" && h !== 12) h += 12;
    if (period === "am" && h === 12) h = 0;
  }
  if (h > 23 || min > 59) return null;
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

export function addMinutes(hhmm: string, minutes: number): string | null {
  const [h, m] = hhmm.split(":").map(Number);
  const total = h! * 60 + m! + minutes;
  if (total >= 24 * 60) return null; // classes are same-day only
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function parseBool(cell: RawCell | undefined): boolean | null {
  if (typeof cell === "boolean") return cell;
  const s = text(cell).toLowerCase();
  if (!s || ["no", "n", "false", "0"].includes(s)) return false;
  if (["yes", "y", "true", "1", "exam"].includes(s)) return true;
  return null;
}

function isUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Turns the file's cells into validated rows and works out, against the
 * database, which are new and which already exist. Reads only.
 */
export async function planBulkClasses(
  cells: RawCell[][]
): Promise<{ error: string } | { rows: PlannedRow[] }> {
  if (cells.length < 2) return { error: "The file needs a header row and at least one class." };

  const header = cells[0]!.map((h) => normaliseHeader(text(h)));
  const col = (name: Column) => header.indexOf(name);
  for (const required of ["course", "date", "start_time"] as const) {
    if (col(required) === -1) {
      return {
        error: `Missing the "${required}" column. Download the template to see the columns.`,
      };
    }
  }
  if (col("end_time") === -1 && col("duration_minutes") === -1) {
    return { error: 'Add an "end_time" or a "duration_minutes" column.' };
  }

  const body = cells.slice(1);
  if (body.length > MAX_BULK_ROWS) {
    return { error: `Files are limited to ${MAX_BULK_ROWS} classes.` };
  }

  const [courses, batches] = await Promise.all([
    prisma.course.findMany({ select: { id: true, code: true, name: true } }),
    prisma.batch.findMany({ select: { id: true, name: true } }),
  ]);
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const courseByCode = new Map(courses.map((c) => [norm(c.code), c]));
  const coursesByName = new Map<string, typeof courses>();
  for (const c of courses) {
    const list = coursesByName.get(norm(c.name)) ?? [];
    list.push(c);
    coursesByName.set(norm(c.name), list);
  }
  const batchByName = new Map(batches.map((b) => [norm(b.name), b]));

  const get = (r: RawCell[], name: Column) => (col(name) === -1 ? undefined : r[col(name)]);

  const rows: PlannedRow[] = body.map((r, i) => {
    const errors: string[] = [];
    const courseText = text(get(r, "course"));
    const batchText = text(get(r, "batch"));

    let course: (typeof courses)[number] | undefined = courseByCode.get(norm(courseText));
    if (!course && courseText) {
      const byName = coursesByName.get(norm(courseText)) ?? [];
      if (byName.length > 1) errors.push("Two courses have this name; use the course code.");
      course = byName.length === 1 ? byName[0] : undefined;
    }
    if (!courseText) errors.push("Course is empty.");
    else if (!course && errors.length === 0) errors.push(`No course "${courseText}".`);

    const batch = batchText ? batchByName.get(norm(batchText)) : undefined;
    if (batchText && !batch) errors.push(`No batch "${batchText}".`);

    const date = parseDateCell(get(r, "date"));
    if (!date) errors.push("Date must be YYYY-MM-DD or DD/MM/YYYY.");

    const startTime = parseTimeCell(get(r, "start_time"));
    if (!startTime) errors.push("Start time must look like 19:00 or 7:00 PM.");

    let endTime: string | null = null;
    const endRaw = get(r, "end_time");
    if (text(endRaw)) {
      endTime = parseTimeCell(endRaw);
      if (!endTime) errors.push("End time must look like 20:30 or 8:30 PM.");
    } else {
      const minutes = Number(text(get(r, "duration_minutes")));
      if (!Number.isInteger(minutes) || minutes < 5 || minutes > 720) {
        errors.push("Give an end time or a duration in minutes.");
      } else if (startTime) {
        endTime = addMinutes(startTime, minutes);
        if (!endTime) errors.push("The class would run past midnight.");
      }
    }
    if (startTime && endTime && endTime <= startTime) {
      errors.push("End time must be after start time.");
    }

    const topic = text(get(r, "topic"));
    if (topic.length > 150) errors.push("Topic is longer than 150 characters.");
    const meetingLink = text(get(r, "meeting_link"));
    if (meetingLink && !isUrl(meetingLink)) errors.push("Meeting link isn't a web address.");
    const recordingUrl = text(get(r, "recording_url"));
    if (recordingUrl && !isUrl(recordingUrl)) errors.push("Recording link isn't a web address.");
    const location = text(get(r, "location"));
    if (location.length > 120) errors.push("Location is longer than 120 characters.");
    const isExam = parseBool(get(r, "is_exam"));
    if (isExam === null) errors.push('is_exam should be "yes" or "no".');

    const preview: PlannedRow = {
      row: i + 2,
      courseLabel: course ? `${course.code} — ${course.name}` : courseText,
      batchLabel: batch ? batch.name : batchText || "All batches",
      date: date ?? text(get(r, "date")),
      startTime: startTime ?? text(get(r, "start_time")),
      endTime: endTime ?? "",
      topic,
      meetingLink,
      status: errors.length ? "error" : "new",
      errors,
    };
    if (errors.length === 0 && course && date && startTime && endTime) {
      const specificDate = parseISODate(date);
      preview.courseId = course.id;
      preview.batchId = batch?.id ?? null;
      preview.data = {
        specificDate,
        dayOfWeek: specificDate.getUTCDay(),
        startTime,
        endTime,
        topic: topic || null,
        meetingLink: meetingLink || null,
        recordingUrl: recordingUrl || null,
        location: location || null,
        isExam: isExam ?? false,
      };
    }
    return preview;
  });

  // Duplicates inside the file itself.
  const seen = new Map<string, number>();
  for (const r of rows) {
    if (!r.data) continue;
    const key = `${r.courseId}|${r.batchId}|${r.date}|${r.data.startTime}`;
    const first = seen.get(key);
    if (first) {
      r.status = "error";
      r.errors.push(`Same course, batch, date and time as row ${first}.`);
      r.data = undefined;
    } else {
      seen.set(key, r.row);
    }
  }

  // Which valid rows already exist in the timetable.
  const valid = rows.filter((r) => r.data);
  if (valid.length) {
    const existing = await prisma.timetableSlot.findMany({
      where: {
        courseId: { in: Array.from(new Set(valid.map((r) => r.courseId!))) },
        specificDate: { in: Array.from(new Set(valid.map((r) => r.data!.specificDate))) },
      },
      select: { id: true, courseId: true, batchId: true, specificDate: true, startTime: true },
    });
    const byKey = new Map(
      existing.map((s) => [
        `${s.courseId}|${s.batchId}|${formatISODate(s.specificDate!)}|${s.startTime}`,
        s.id,
      ])
    );
    for (const r of valid) {
      const id = byKey.get(`${r.courseId}|${r.batchId}|${r.date}|${r.data!.startTime}`);
      r.existingId = id ?? null;
      if (id) r.status = "exists";
    }
  }

  return { rows };
}

/** Writes the valid rows. Existing classes are updated only when asked. */
export async function saveBulkClasses(
  rows: PlannedRow[],
  actorId: string,
  updateExisting: boolean
): Promise<{ created: number; updated: number; skipped: number }> {
  const toCreate = rows.filter((r) => r.data && !r.existingId);
  const toUpdate = updateExisting ? rows.filter((r) => r.data && r.existingId) : [];

  await prisma.$transaction([
    ...toCreate.map((r) =>
      prisma.timetableSlot.create({
        data: {
          ...r.data!,
          courseId: r.courseId!,
          batchId: r.batchId ?? null,
          createdById: actorId,
        },
      })
    ),
    ...toUpdate.map((r) =>
      prisma.timetableSlot.update({
        where: { id: r.existingId! },
        data: { ...r.data!, isActive: true },
      })
    ),
  ]);

  return {
    created: toCreate.length,
    updated: toUpdate.length,
    skipped: rows.length - toCreate.length - toUpdate.length,
  };
}
