"use client";

import { useState } from "react";
import { Plus, Upload } from "lucide-react";
import TimetableSlotForm from "@/components/timetable/TimetableSlotForm";
import BulkAddClassesForm from "@/components/timetable/BulkAddClassesForm";
import TimetableManagementTable from "@/components/timetable/TimetableManagementTable";
import type { CourseOption, BatchOption } from "@/types/attendance";
import type { TimetableSlotItem } from "@/types/timetable";

export default function TimetableAdminView({
  slots,
  courses,
  batches,
}: {
  slots: TimetableSlotItem[];
  courses: CourseOption[];
  batches: BatchOption[];
}) {
  const [showCreate, setShowCreate] = useState(false);
  const [showBulk, setShowBulk] = useState(false);
  const [editing, setEditing] = useState<TimetableSlotItem | null>(null);

  return (
    <div className="space-y-6">
      {!showCreate && !showBulk && !editing && (
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => setShowCreate(true)}
            className="flex items-center gap-1.5 rounded-sm bg-ink-900 px-3.5 py-2 text-xs font-medium text-parchment-50 hover:bg-ink-800"
          >
            <Plus size={14} aria-hidden="true" />
            Add a class
          </button>
          <button
            onClick={() => setShowBulk(true)}
            className="flex items-center gap-1.5 rounded-sm border border-ink-900/20 bg-white px-3.5 py-2 text-xs font-medium text-ink-900 hover:bg-ink-900/5"
          >
            <Upload size={14} aria-hidden="true" />
            Bulk add classes
          </button>
        </div>
      )}

      {showBulk && <BulkAddClassesForm onDone={() => setShowBulk(false)} />}

      {showCreate && (
        <TimetableSlotForm
          courses={courses}
          batches={batches}
          onSaved={() => setShowCreate(false)}
          onCancel={() => setShowCreate(false)}
        />
      )}

      {editing && (
        <TimetableSlotForm
          courses={courses}
          batches={batches}
          initial={editing}
          onSaved={() => setEditing(null)}
          onCancel={() => setEditing(null)}
        />
      )}

      <TimetableManagementTable slots={slots} onEdit={setEditing} />
    </div>
  );
}
