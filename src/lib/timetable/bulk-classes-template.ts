// Client-safe pieces of the bulk class import (no Prisma / ExcelJS here),
// so the admin page can build the template download in the browser.

export const BULK_COLUMNS = [
  "course",
  "batch",
  "date",
  "start_time",
  "end_time",
  "duration_minutes",
  "topic",
  "meeting_link",
  "recording_url",
  "location",
  "is_exam",
] as const;

/** The downloadable template: the header plus one filled-in example row. */
export function bulkTemplateCsv(example?: { course: string; batch: string }): string {
  const row = [
    example?.course ?? "COURSE-CODE",
    example?.batch ?? "",
    "2027-01-04",
    "19:00",
    "",
    "90",
    "Session 1 - Topic of the class",
    "https://us05web.zoom.us/j/123456789",
    "",
    "",
    "no",
  ];
  const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  return `${BULK_COLUMNS.join(",")}\r\n${row.map(esc).join(",")}\r\n`;
}
