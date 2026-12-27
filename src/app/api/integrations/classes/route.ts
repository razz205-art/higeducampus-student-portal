import { NextRequest, NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/db/prisma";
import { rateLimit } from "@/lib/security/rate-limit";
import { verifyIntegrationKey } from "@/lib/integrations/api-key";
import { formatISODate, parseISODate } from "@/lib/utils/date";

/**
 * Integrations API for class schedules — lets a trusted server-side caller
 * (e.g. the institution's assistant) post class dates, times, topics and
 * meeting links straight into the timetable, without an interactive login.
 *
 * Classes are stored as one-time TimetableSlot rows (specificDate set), the
 * same rows the admin timetable form creates, so they appear in the
 * student/faculty timetables, "Upcoming Classes" and the morning schedule
 * notification with no extra wiring. No schema change.
 *
 * Auth: `Authorization: Bearer <LMS_INTEGRATION_KEY>` (see
 * lib/integrations/api-key.ts). All times are "HH:MM" 24-hour, in the same
 * local (IST) clock the admin form uses.
 *
 *   GET    /api/integrations/classes                  -> courses (+ batches)
 *   GET    /api/integrations/classes?courseCode=XYZ   -> + that course's classes
 *   POST   /api/integrations/classes                  -> create/update one-time classes
 *   PATCH  /api/integrations/classes                  -> update one class by id
 *   DELETE /api/integrations/classes?id=...           -> disable one class (soft)
 */

export const dynamic = "force-dynamic";

const timeRegex = /^([01]\d|2[0-3]):[0-5]\d$/;
const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CLASSES_PER_REQUEST = 60;

const TIMETABLE_PATHS = ["/academic-admin/timetable", "/student/timetable", "/faculty/timetable"];

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function clientIp(req: NextRequest): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

/** Shared gate: rate limit first (so key guessing is throttled), then the key. */
function guard(req: NextRequest): NextResponse | null {
  const { success } = rateLimit(`integrations:${clientIp(req)}`, {
    limit: 60,
    windowMs: 60_000,
  });
  if (!success) return json({ error: "Too many requests." }, 429);

  const authResult = verifyIntegrationKey(req);
  if (!authResult.ok) return json({ error: authResult.error }, authResult.status);
  return null;
}

function addMinutes(hhmm: string, minutes: number): string | null {
  const [h, m] = hhmm.split(":").map(Number);
  const total = h! * 60 + m! + minutes;
  if (total >= 24 * 60) return null; // would cross midnight; slots are same-day only
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function isRealDate(iso: string): boolean {
  const d = parseISODate(iso);
  return !Number.isNaN(d.getTime()) && formatISODate(d) === iso;
}

const optionalUrl = z.union([z.string().trim().url("Enter a valid URL."), z.literal(""), z.null()]);
const optionalText = (max: number) => z.union([z.string().trim().max(max), z.null()]);

const courseRefSchema = z
  .object({
    id: z.string().min(1).optional(),
    code: z.string().trim().min(1).optional(),
    name: z.string().trim().min(1).optional(),
  })
  .refine((c) => c.id || c.code || c.name, {
    message: "Give course.id, course.code or course.name.",
  });

const classInputSchema = z
  .object({
    date: z
      .string()
      .regex(dateRegex, "Use YYYY-MM-DD for date.")
      .refine(isRealDate, "Not a real date."),
    startTime: z.string().regex(timeRegex, "Use 24-hour HH:MM for startTime."),
    endTime: z.string().regex(timeRegex, "Use 24-hour HH:MM for endTime.").optional(),
    durationMinutes: z.number().int().min(5).max(720).optional(),
    topic: optionalText(150).optional(),
    meetingLink: optionalUrl.optional(),
    recordingUrl: optionalUrl.optional(),
    location: optionalText(120).optional(),
    isExam: z.boolean().optional(),
  })
  .refine((c) => c.endTime || c.durationMinutes, {
    message: "Give endTime or durationMinutes for each class.",
  });

const postSchema = z.object({
  course: courseRefSchema,
  batchId: z.union([z.string().min(1), z.null()]).optional(),
  classes: z.array(classInputSchema).min(1).max(MAX_CLASSES_PER_REQUEST),
  dryRun: z.boolean().optional(),
});

const patchSchema = z.object({
  id: z.string().min(1),
  date: z.string().regex(dateRegex).refine(isRealDate, "Not a real date.").optional(),
  startTime: z.string().regex(timeRegex).optional(),
  endTime: z.string().regex(timeRegex).optional(),
  topic: optionalText(150).optional(),
  meetingLink: optionalUrl.optional(),
  recordingUrl: optionalUrl.optional(),
  location: optionalText(120).optional(),
  isExam: z.boolean().optional(),
  isActive: z.boolean().optional(),
});

type CourseRef = z.infer<typeof courseRefSchema>;

async function resolveCourse(
  ref: CourseRef
): Promise<
  { course: { id: string; code: string; name: string } } | { error: string; status: number }
> {
  const select = { id: true, code: true, name: true } as const;
  if (ref.id) {
    const course = await prisma.course.findUnique({ where: { id: ref.id }, select });
    return course ? { course } : { error: "Course not found.", status: 404 };
  }
  if (ref.code) {
    const course = await prisma.course.findFirst({
      where: { code: { equals: ref.code, mode: "insensitive" } },
      select,
    });
    return course ? { course } : { error: "Course not found.", status: 404 };
  }
  const matches = await prisma.course.findMany({
    where: { name: { equals: ref.name!, mode: "insensitive" } },
    select,
    take: 2,
  });
  if (matches.length === 0) return { error: "Course not found.", status: 404 };
  if (matches.length > 1) {
    return { error: "More than one course has that name; use course.code.", status: 409 };
  }
  return { course: matches[0]! };
}

/** The user the API writes as (TimetableSlot.createdById, AuditLog.userId). */
async function resolveActor(): Promise<{ id: string } | null> {
  const email = process.env.LMS_INTEGRATION_ACTOR_EMAIL?.trim();
  if (email) {
    const user = await prisma.user.findFirst({
      where: {
        email: { equals: email, mode: "insensitive" },
        isActive: true,
        role: { in: ["ACADEMIC_ADMIN", "SUPER_ADMIN"] },
      },
      select: { id: true },
    });
    if (user) return user;
  }
  return prisma.user.findFirst({
    where: { role: "SUPER_ADMIN", isActive: true },
    select: { id: true },
    orderBy: { createdAt: "asc" },
  });
}

function slotOut(s: {
  id: string;
  courseId: string;
  batchId: string | null;
  topic: string | null;
  specificDate: Date | null;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  location: string | null;
  meetingLink: string | null;
  recordingUrl: string | null;
  isActive: boolean;
  isExam: boolean;
}) {
  return {
    id: s.id,
    courseId: s.courseId,
    batchId: s.batchId,
    date: s.specificDate ? formatISODate(s.specificDate) : null,
    dayOfWeek: s.dayOfWeek,
    startTime: s.startTime,
    endTime: s.endTime,
    topic: s.topic,
    location: s.location,
    meetingLink: s.meetingLink,
    recordingUrl: s.recordingUrl,
    isActive: s.isActive,
    isExam: s.isExam,
    recurring: s.specificDate === null,
  };
}

function revalidateTimetables() {
  for (const p of TIMETABLE_PATHS) revalidatePath(p);
}

export async function GET(req: NextRequest) {
  const blocked = guard(req);
  if (blocked) return blocked;

  const courseId = req.nextUrl.searchParams.get("courseId");
  const courseCode = req.nextUrl.searchParams.get("courseCode");

  if (!courseId && !courseCode) {
    const courses = await prisma.course.findMany({
      select: {
        id: true,
        code: true,
        name: true,
        courseBatches: { select: { batch: { select: { id: true, name: true } } } },
      },
      orderBy: { name: "asc" },
    });
    return json({
      courses: courses.map((c) => ({
        id: c.id,
        code: c.code,
        name: c.name,
        batches: c.courseBatches.map((cb) => cb.batch),
      })),
    });
  }

  const resolved = await resolveCourse(courseId ? { id: courseId } : { code: courseCode! });
  if ("error" in resolved) return json({ error: resolved.error }, resolved.status);

  const slots = await prisma.timetableSlot.findMany({
    where: { courseId: resolved.course.id },
    orderBy: [{ specificDate: "asc" }, { dayOfWeek: "asc" }, { startTime: "asc" }],
  });
  return json({ course: resolved.course, classes: slots.map(slotOut) });
}

/**
 * Create or update one-time classes for a course. A class is matched on
 * (course, batch, date, startTime): posting the same class twice updates
 * it instead of making a duplicate, so a schedule can be re-sent safely.
 * `dryRun: true` validates and reports what would change, writing nothing.
 */
export async function POST(req: NextRequest) {
  const blocked = guard(req);
  if (blocked) return blocked;

  const body = await req.json().catch(() => null);
  const parsed = postSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return json({ error: issue?.message ?? "Invalid input.", path: issue?.path ?? [] }, 400);
  }
  const { course: courseRef, classes, dryRun } = parsed.data;
  const batchId = parsed.data.batchId ?? null;

  const resolved = await resolveCourse(courseRef);
  if ("error" in resolved) return json({ error: resolved.error }, resolved.status);
  const { course } = resolved;

  if (batchId) {
    const batch = await prisma.batch.findUnique({ where: { id: batchId }, select: { id: true } });
    if (!batch) return json({ error: "Batch not found." }, 404);
  }

  // Normalise every class first so one bad row rejects the whole request.
  const rows: {
    specificDate: Date;
    dayOfWeek: number;
    startTime: string;
    endTime: string;
    topic: string | null;
    meetingLink: string | null;
    recordingUrl: string | null;
    location: string | null;
    isExam: boolean;
  }[] = [];
  for (const [index, c] of classes.entries()) {
    const endTime = c.endTime ?? addMinutes(c.startTime, c.durationMinutes!);
    if (!endTime || endTime <= c.startTime) {
      return json(
        { error: "End time must be after start time, on the same day.", path: ["classes", index] },
        400
      );
    }
    const specificDate = parseISODate(c.date);
    rows.push({
      specificDate,
      dayOfWeek: specificDate.getUTCDay(),
      startTime: c.startTime,
      endTime,
      topic: c.topic || null,
      meetingLink: c.meetingLink || null,
      recordingUrl: c.recordingUrl || null,
      location: c.location || null,
      isExam: c.isExam ?? false,
    });
  }

  const seen = new Set<string>();
  for (const r of rows) {
    const key = `${formatISODate(r.specificDate)} ${r.startTime}`;
    if (seen.has(key)) return json({ error: `Two classes share ${key}.` }, 400);
    seen.add(key);
  }

  const existing = await prisma.timetableSlot.findMany({
    where: {
      courseId: course.id,
      batchId,
      specificDate: { in: rows.map((r) => r.specificDate) },
    },
    select: { id: true, specificDate: true, startTime: true },
  });
  const existingByKey = new Map(
    existing.map((s) => [`${formatISODate(s.specificDate!)} ${s.startTime}`, s.id])
  );

  const plan = rows.map((r) => {
    const key = `${formatISODate(r.specificDate)} ${r.startTime}`;
    const id = existingByKey.get(key);
    return { row: r, existingId: id ?? null };
  });

  if (dryRun) {
    return json({
      dryRun: true,
      course,
      batchId,
      wouldCreate: plan.filter((p) => !p.existingId).length,
      wouldUpdate: plan.filter((p) => p.existingId).length,
      classes: plan.map((p) => ({
        action: p.existingId ? "update" : "create",
        id: p.existingId,
        date: formatISODate(p.row.specificDate),
        startTime: p.row.startTime,
        endTime: p.row.endTime,
        topic: p.row.topic,
        meetingLink: p.row.meetingLink,
      })),
    });
  }

  const actor = await resolveActor();
  if (!actor) return json({ error: "No active admin account to write as." }, 500);

  const results = await prisma.$transaction(
    plan.map((p) =>
      p.existingId
        ? prisma.timetableSlot.update({
            where: { id: p.existingId },
            data: { ...p.row, isActive: true },
          })
        : prisma.timetableSlot.create({
            data: { ...p.row, courseId: course.id, batchId, createdById: actor.id },
          })
    )
  );

  await prisma.auditLog.create({
    data: {
      userId: actor.id,
      event: "INTEGRATION_CLASSES_UPSERT",
      ipAddress: clientIp(req),
      metadata: {
        courseId: course.id,
        batchId,
        created: plan.filter((p) => !p.existingId).length,
        updated: plan.filter((p) => p.existingId).length,
        slotIds: results.map((r) => r.id),
      },
    },
  });

  revalidateTimetables();

  return json(
    {
      course,
      batchId,
      created: plan.filter((p) => !p.existingId).length,
      updated: plan.filter((p) => p.existingId).length,
      classes: results.map(slotOut),
    },
    201
  );
}

export async function PATCH(req: NextRequest) {
  const blocked = guard(req);
  if (blocked) return blocked;

  const body = await req.json().catch(() => null);
  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return json({ error: issue?.message ?? "Invalid input.", path: issue?.path ?? [] }, 400);
  }
  const { id, date, ...rest } = parsed.data;

  const current = await prisma.timetableSlot.findUnique({ where: { id } });
  if (!current) return json({ error: "Class not found." }, 404);

  const startTime = rest.startTime ?? current.startTime;
  const endTime = rest.endTime ?? current.endTime;
  if (endTime <= startTime) return json({ error: "End time must be after start time." }, 400);

  const data: Record<string, unknown> = { startTime, endTime };
  if (date) {
    if (!current.specificDate) {
      return json(
        { error: "This is a weekly recurring class; it has no single date to move." },
        400
      );
    }
    const specificDate = parseISODate(date);
    data.specificDate = specificDate;
    data.dayOfWeek = specificDate.getUTCDay();
  }
  if (rest.topic !== undefined) data.topic = rest.topic || null;
  if (rest.meetingLink !== undefined) data.meetingLink = rest.meetingLink || null;
  if (rest.recordingUrl !== undefined) data.recordingUrl = rest.recordingUrl || null;
  if (rest.location !== undefined) data.location = rest.location || null;
  if (rest.isExam !== undefined) data.isExam = rest.isExam;
  if (rest.isActive !== undefined) data.isActive = rest.isActive;

  const updated = await prisma.timetableSlot.update({ where: { id }, data });

  const actor = await resolveActor();
  await prisma.auditLog.create({
    data: {
      userId: actor?.id ?? null,
      event: "INTEGRATION_CLASS_UPDATE",
      ipAddress: clientIp(req),
      metadata: { slotId: id, fields: Object.keys(data) },
    },
  });

  revalidateTimetables();
  return json({ class: slotOut(updated) });
}

/** Soft delete: the class is disabled (hidden), not removed, so it can be restored with PATCH. */
export async function DELETE(req: NextRequest) {
  const blocked = guard(req);
  if (blocked) return blocked;

  const id = req.nextUrl.searchParams.get("id");
  if (!id) return json({ error: "Give ?id= of the class to disable." }, 400);

  const current = await prisma.timetableSlot.findUnique({ where: { id }, select: { id: true } });
  if (!current) return json({ error: "Class not found." }, 404);

  const updated = await prisma.timetableSlot.update({ where: { id }, data: { isActive: false } });

  const actor = await resolveActor();
  await prisma.auditLog.create({
    data: {
      userId: actor?.id ?? null,
      event: "INTEGRATION_CLASS_DISABLE",
      ipAddress: clientIp(req),
      metadata: { slotId: id },
    },
  });

  revalidateTimetables();
  return json({ class: slotOut(updated) });
}
