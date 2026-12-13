import type { TeamFlowProfile } from "../shared/types.js";
import { developmentPlanSchema, type DevelopmentPlan, type DevelopmentSuggestion } from "./development_plan_schema.js";
import { rankScheduledStaff, type ScheduledStaffProfile as Seat } from "./staff_scheduler.js";

type Slot = NonNullable<DevelopmentSuggestion["integration_reviews"]>[number];

/** The caller supplies only qualified writers and policy-eligible reviewers. */
export function suggestDevelopmentSeats(
  draft: DevelopmentSuggestion, pool: Seat[], flow: TeamFlowProfile,
  independent: (reviewer: Seat, author: Seat) => boolean,
): DevelopmentPlan {
  const mode = flow.enabled ? flow.active_mode : "balanced";
  const tier = flow.enabled ? flow.modes[mode] : undefined;
  const writers = rankScheduledStaff(mode, pool.filter(p => p.role === "author" || p.role === "worker"), tier?.execute_slots);
  const reviewers = rankScheduledStaff(mode, pool.filter(p => p.role === "verifier"), tier?.review_slots);
  const ids = new Set([...draft.tasks.map(t => t.id), ...draft.tasks.flatMap(t => (t.reviews ?? []).map(r => r.id)),
    ...(draft.integration_reviews ?? []).map(r => r.id)]);
  const defaultReview = (integration: boolean): Slot => {
    let n = 1;
    while (ids.has(`review-${n}`)) n++;
    const id = `review-${n}`;
    ids.add(id);
    return { id, required: true, scope: integration ? "核查集成候选的跨任务兼容性与整体验收条件" : "核查本项写入范围、交付目标与回归风险" };
  };
  const tasks = draft.tasks.map(t => ({ ...t, reviews: t.reviews?.length ? t.reviews : [defaultReview(false)] }));
  const integration = draft.integration_reviews?.length ? draft.integration_reviews : tasks.length > 1 ? [defaultReview(true)] : [];
  const reviewerIds = new Set(reviewers.map(p => p.staff_id));
  for (const slots of [integration, ...tasks.map(t => t.reviews)]) {
    const pinned = new Set<string>();
    for (const slot of slots) {
      if (!slot.staff_id) continue;
      if (!reviewerIds.has(slot.staff_id)) throw new Error(`审核项 ${slot.id} 点名的审核员 ${slot.staff_id} 不满足只读或可用性要求，未替换。`);
      if (pinned.has(slot.staff_id)) throw new Error(`审核项 ${slot.id} 重复点名同一审核员。`);
      pinned.add(slot.staff_id);
    }
  }
  const compatible = new Map(writers.map(w => [w, new Set(reviewers.filter(r => independent(r, w)))]));
  // No command-based proof is permitted in this review path. Apart from pins,
  // all slots on one target therefore have the same eligible reviewers.
  const fits = (slots: Slot[], available: Seat[]) => available.length >= slots.length &&
    slots.every(s => !s.staff_id || available.some(p => p.staff_id === s.staff_id));
  const candidates = tasks.map((task, index) => {
    const authors = writers.filter(a => !task.author_staff_id || a.staff_id === task.author_staff_id);
    if (!authors.length) throw new Error(`任务 ${task.id} 缺少可用且有当前仓库 Git 提交资格的执行席${task.author_staff_id ? `（点名 ${task.author_staff_id}，未替换）` : ""}。`);
    const choices = authors.filter(a => fits(task.reviews, [...compatible.get(a)!]));
    if (!choices.length) throw new Error(`任务 ${task.id} 无法配齐 ${task.reviews.length} 位独立审核员，请核对点名、后端及模型厂商。`);
    return { index, task, choices };
  }).sort((a,b) => Number(!a.task.author_staff_id) - Number(!b.task.author_staff_id) ||
    a.choices.length - b.choices.length || a.task.depends_on.length - b.task.depends_on.length);

  // Reuse is legal across tasks. Only the intersection of remaining integration
  // reviewers affects feasibility, not the path by which we reached that set.
  const assigned = new Map<number, Seat>();
  const impossible = new Set<string>();
  function assign(i: number, remaining: Seat[]): Seat[] | null {
    if (!fits(integration, remaining)) return null;
    const entry = candidates[i];
    if (!entry) return remaining;
    const key = JSON.stringify([i, remaining.map(p => p.staff_id)]);
    if (impossible.has(key)) return null;
    const ready = new Set([...assigned].filter(([j]) => !tasks[j]!.depends_on.length).map(([,p]) => p));
    const choices = entry.task.depends_on.length ? entry.choices : [...entry.choices].sort((a, b) => Number(ready.has(a)) - Number(ready.has(b)));
    for (const writer of choices) {
      assigned.set(entry.index, writer);
      const result = assign(i + 1, remaining.filter(r => compatible.get(writer)!.has(r)));
      if (result) return result;
      assigned.delete(entry.index);
    }
    impossible.add(key);
    return null;
  }
  const common = assign(0, reviewers);
  if (!common) throw new Error(`集成审核缺口：无法配齐 ${integration.length} 位同时独立于所有作者的审核员。请调整分工或补充其他厂商的只读审核员。`);
  const load = new Map<Seat, number>();
  function fill(slots: Slot[], available: Seat[]) {
    const used = new Set(slots.map(s => s.staff_id));
    const free = available.filter(p => !used.has(p.staff_id)).sort((a,b) => (load.get(a) ?? 0) - (load.get(b) ?? 0));
    return slots.map(slot => {
      const seat = slot.staff_id ? available.find(p => p.staff_id === slot.staff_id)! : free.shift()!;
      load.set(seat, (load.get(seat) ?? 0) + 1);
      return { ...slot, staff_id: seat.staff_id };
    });
  }
  return developmentPlanSchema.parse({ ...draft, tasks: tasks.map((task, i) => {
    const author = assigned.get(i)!;
    return { ...task, author_staff_id: author.staff_id, reviews: fill(task.reviews, [...compatible.get(author)!]) };
  }), integration_reviews: fill(integration, common) });
}
