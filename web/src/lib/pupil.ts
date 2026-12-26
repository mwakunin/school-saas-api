const LEFT: Record<string, string> = {
  transferred_out: "Transferred out",
  graduated: "Finished here",
  withdrawn: "Withdrawn",
  deceased: "Deceased",
};

/** The class a pupil is in, or why they are in none. */
export function placeOf(status: string, className: string | null): string {
  return LEFT[status] ?? className ?? "Not in a class";
}

/** The same, from a row of the register. */
export function classOf(student: {
  status: string;
  currentEnrollment: { stream: { name: string; gradeLevel: { name: string } } } | null;
}): string {
  const stream = student.currentEnrollment?.stream;
  return placeOf(student.status, stream ? `${stream.gradeLevel.name} ${stream.name}` : null);
}
