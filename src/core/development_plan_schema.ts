import { z } from "zod";
import { WORKER_INPUTS } from "./worker_inputs.js";

const compactId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,31}$/);
const staffId = z.string().trim().min(1).max(128);

/**
 * Paths use POSIX separators on every host. A trailing slash explicitly means
 * a directory prefix; otherwise the entry authorizes exactly one file path.
 */
const reviewedPath = z.string().min(1).max(240).superRefine((value, ctx) => {
  if (value !== value.trim() || value.startsWith("/") || value.startsWith("-") || /^[A-Za-z]:/.test(value) || value.includes("\\") || /[\u0000-\u001f\u007f*?\[\]{}]/.test(value)) {
    ctx.addIssue({ code: "custom", message: "Use a safe relative POSIX path without globs." });
    return;
  }
  const filePath = value.endsWith("/") ? value.slice(0, -1) : value;
  const segments = filePath.split("/");
  if (!filePath || segments.some((segment) => !segment || segment === "." || segment === ".." || segment.toLowerCase() === ".git")) {
    ctx.addIssue({ code: "custom", message: "Path segments cannot be empty, '.' or '..'." });
  }
});

const reviewSchema = z.strictObject({
  id: compactId,
  staff_id: staffId,
  scope: z.string().trim().min(1).max(240).optional(),
  required: z.boolean(),
  inputs: WORKER_INPUTS.optional(),
}).superRefine((review, ctx) => {
  if (review.required && !review.scope) {
    ctx.addIssue({ code: "custom", path: ["scope"], message: "A required review needs an explicit scope." });
  }
});

const taskSchema = z.strictObject({
  id: compactId,
  title: z.string().trim().min(1).max(120),
  objective: z.string().trim().min(1).max(2000),
  paths: z.array(reviewedPath).min(1).max(20),
  depends_on: z.array(compactId).max(5),
  author_staff_id: staffId,
  reviews: z.array(reviewSchema).min(1).max(4),
  inputs: WORKER_INPUTS.optional(),
}).superRefine((task, ctx) => {
  if (new Set(task.paths).size !== task.paths.length) {
    ctx.addIssue({ code: "custom", path: ["paths"], message: "Write paths must be unique within a task." });
  }
  if (new Set(task.depends_on).size !== task.depends_on.length) {
    ctx.addIssue({ code: "custom", path: ["depends_on"], message: "Dependencies must be unique." });
  }
  if (!task.reviews.some((review) => review.required)) {
    ctx.addIssue({ code: "custom", path: ["reviews"], message: "Every execution task needs at least one required review." });
  }
  if (new Set(task.reviews.map((review) => review.id)).size !== task.reviews.length) {
    ctx.addIssue({ code: "custom", path: ["reviews"], message: "Review IDs must be unique within a task." });
  }
  if (new Set(task.reviews.map((review) => review.staff_id)).size !== task.reviews.length) {
    ctx.addIssue({ code: "custom", path: ["reviews"], message: "A reviewer can occupy only one review slot per task." });
  }
  if (task.reviews.some((review) => review.staff_id === task.author_staff_id)) {
    ctx.addIssue({ code: "custom", path: ["reviews"], message: "An execution author cannot formally review their own task." });
  }
});

export const developmentPlanSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  goal: z.string().trim().min(1).max(4000),
  acceptance: z.array(z.string().trim().min(1).max(500)).min(1).max(12),
  tasks: z.array(taskSchema).min(1).max(6),
  integration_reviews: z.array(reviewSchema).max(4),
}).superRefine((plan, ctx) => {
  const taskIds = new Set(plan.tasks.map((task) => task.id));
  if (taskIds.size !== plan.tasks.length) {
    ctx.addIssue({ code: "custom", path: ["tasks"], message: "Task IDs must be unique." });
  }
  const reviewIds = [
    ...plan.tasks.flatMap((task) => task.reviews.map((review) => review.id)),
    ...plan.integration_reviews.map((review) => review.id),
  ];
  const allIds = [...plan.tasks.map((task) => task.id), ...reviewIds];
  if (new Set(allIds).size !== allIds.length) {
    ctx.addIssue({ code: "custom", path: ["integration_reviews"], message: "Task and review IDs must be unique across the plan." });
  }
  const authors = new Set(plan.tasks.map((task) => task.author_staff_id));
  if (plan.integration_reviews.some((review) => authors.has(review.staff_id))) {
    ctx.addIssue({ code: "custom", path: ["integration_reviews"], message: "Integration review must be independent of every execution author." });
  }
  if (new Set(plan.integration_reviews.map((review) => review.staff_id)).size !== plan.integration_reviews.length) {
    ctx.addIssue({ code: "custom", path: ["integration_reviews"], message: "An integration reviewer can occupy only one review slot." });
  }
  if (plan.tasks.length > 1 && !plan.integration_reviews.some((review) => review.required)) {
    ctx.addIssue({ code: "custom", path: ["integration_reviews"], message: "A multi-task plan needs at least one required integration review." });
  }

  const taskById = new Map(plan.tasks.map((task) => [task.id, task]));
  for (let index = 0; index < plan.tasks.length; index++) {
    const task = plan.tasks[index]!;
    for (const dependency of task.depends_on) {
      if (!taskById.has(dependency)) {
        ctx.addIssue({ code: "custom", path: ["tasks", index, "depends_on"], message: `Unknown dependency '${dependency}'.` });
      } else if (dependency === task.id) {
        ctx.addIssue({ code: "custom", path: ["tasks", index, "depends_on"], message: "A task cannot depend on itself." });
      }
    }
  }

  const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (taskById.get(from)?.depends_on ?? []).some((dependency) => reaches(dependency, target, seen));
  };
  for (let index = 0; index < plan.tasks.length; index++) {
    const task = plan.tasks[index]!;
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const hasCycle = (id: string): boolean => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      visiting.add(id);
      for (const dependency of taskById.get(id)?.depends_on ?? []) {
        if (taskById.has(dependency) && hasCycle(dependency)) return true;
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    if (hasCycle(task.id)) {
      ctx.addIssue({ code: "custom", path: ["tasks", index, "depends_on"], message: "Task dependencies must be acyclic." });
      break;
    }
  }

  for (let leftIndex = 0; leftIndex < plan.tasks.length; leftIndex++) {
    const left = plan.tasks[leftIndex]!;
    for (let rightIndex = leftIndex + 1; rightIndex < plan.tasks.length; rightIndex++) {
      const right = plan.tasks[rightIndex]!;
      const overlaps = left.paths.some((a) => right.paths.some((b) => pathsOverlap(a, b)));
      if (overlaps && !reaches(left.id, right.id) && !reaches(right.id, left.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["tasks", rightIndex, "paths"],
          message: `Write ranges overlap between '${left.id}' and '${right.id}'; declare a dependency or split the ranges.`,
        });
      }
    }
  }
});

export type DevelopmentPlan = z.infer<typeof developmentPlanSchema>;

// Only the suggestion operation accepts vacancies. The completed plan must
// still pass developmentPlanSchema, including all review and DAG constraints.
const openReviews = z.array(z.strictObject({
  ...reviewSchema.shape, staff_id: staffId.optional(),
})).max(4).optional();
export const developmentSuggestionSchema = z.strictObject({
  ...developmentPlanSchema.shape,
  tasks: z.array(z.strictObject({
    ...taskSchema.shape, author_staff_id: staffId.optional(), reviews: openReviews,
  })).min(1).max(6),
  integration_reviews: openReviews,
});
export type DevelopmentSuggestion = z.infer<typeof developmentSuggestionSchema>;

function normalizeReviewedPath(value: string): { path: string; directory: boolean } {
  return value.endsWith("/") ? { path: value.slice(0, -1), directory: true } : { path: value, directory: false };
}

function isWithin(path: string, directory: string): boolean {
  return path === directory || path.startsWith(directory + "/");
}

/** True when two exact-file/directory-prefix scopes may write the same path. */
export function pathsOverlap(left: string, right: string): boolean {
  const a = normalizeReviewedPath(left);
  const b = normalizeReviewedPath(right);
  if (!a.directory && !b.directory) return a.path === b.path;
  if (a.directory && b.directory) return isWithin(a.path, b.path) || isWithin(b.path, a.path);
  return a.directory ? isWithin(b.path, a.path) : isWithin(a.path, b.path);
}

/** Throws if any changed path (including both sides of a rename) is outside the reviewed scopes. */
export function assertReviewedPaths(allowed: string[], changed: string[]): void {
  if (changed.some((path) => !allowed.some((scope) => pathsOverlap(scope, path)))) {
    const missing = changed.filter((path) => !allowed.some((scope) => pathsOverlap(scope, path)));
    throw new Error(`Changed paths exceed the reviewed write scope: ${missing.join(", ")}`);
  }
}
