import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertReviewedPaths,
  developmentPlanSchema,
  pathsOverlap,
  type DevelopmentPlan,
} from "../src/core/development_plan_schema.js";

function singleTask(): DevelopmentPlan {
  return {
    title: "Add order filter",
    goal: "Add a filter to the order list.",
    acceptance: ["The filter works with pagination."],
    tasks: [{
      id: "orders",
      title: "Implement order filtering",
      objective: "Add a query option and filter the order list.",
      paths: ["src/orders/"],
      depends_on: [],
      author_staff_id: "backend-author",
      reviews: [{ id: "orders-review", staff_id: "reviewer", scope: "API behavior and pagination", required: true }],
    }],
    integration_reviews: [],
  };
}

describe("development plan schema", () => {
  it("keeps the legacy single-task / single-review plan valid", () => {
    assert.deepEqual(developmentPlanSchema.parse(singleTask()), singleTask());
  });

  it("accepts independent parallel tasks with multiple required reviewers and a required integration review", () => {
    const plan = singleTask();
    plan.tasks[0]!.paths = ["src/orders/api.ts"];
    plan.tasks[0]!.reviews.push({ id: "orders-compat-review", staff_id: "compat-reviewer", scope: "Backwards compatibility", required: true });
    plan.tasks.push({
      id: "orders-ui",
      title: "Implement the order filter UI",
      objective: "Expose the filter and preserve it across pagination.",
      paths: ["src/ui/orders-filter.ts"],
      depends_on: [],
      author_staff_id: "frontend-author",
      reviews: [{ id: "orders-ui-review", staff_id: "ui-reviewer", scope: "Usability and pagination", required: true }],
    });
    plan.integration_reviews.push({
      id: "orders-integration-review",
      staff_id: "integration-reviewer",
      scope: "The integrated filter flow",
      required: true,
    });
    assert.equal(developmentPlanSchema.parse(plan).tasks.length, 2);
  });

  it("allows overlapping writes only when one task transitively depends on the other", () => {
    const plan = singleTask();
    plan.tasks[0]!.paths = ["src/"];
    plan.tasks.push({
      id: "orders-ui",
      title: "Implement the filter UI",
      objective: "Add the order filter UI.",
      paths: ["src/ui/orders-filter.ts"],
      depends_on: ["orders"],
      author_staff_id: "frontend-author",
      reviews: [{ id: "orders-ui-review", staff_id: "ui-reviewer", scope: "UI behavior", required: true }],
    });
    plan.integration_reviews.push({
      id: "orders-integration-review",
      staff_id: "integration-reviewer",
      scope: "Integrated flow",
      required: true,
    });
    assert.equal(developmentPlanSchema.safeParse(plan).success, true);
  });

  it("rejects overlapping parallel write scopes, unknown dependencies, and cycles", () => {
    const plan = singleTask();
    plan.tasks[0]!.paths = ["src/orders/"];
    plan.tasks.push({
      id: "orders-ui",
      title: "Implement the order filter UI",
      objective: "Expose the filter.",
      paths: ["src/orders/filter.ts"],
      depends_on: [],
      author_staff_id: "frontend-author",
      reviews: [{ id: "orders-ui-review", staff_id: "ui-reviewer", scope: "UI behavior", required: true }],
    });
    plan.integration_reviews.push({
      id: "orders-integration-review",
      staff_id: "integration-reviewer",
      scope: "Integration",
      required: true,
    });
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
    plan.tasks[1]!.paths = ["src/ui/filter.ts"];
    plan.tasks[1]!.depends_on = ["missing"];
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
    plan.tasks[1]!.depends_on = ["orders"];
    plan.tasks[0]!.depends_on = ["orders-ui"];
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
  });

  it("requires every task and multi-task plan to have the necessary independent reviews", () => {
    const plan = singleTask();
    plan.tasks[0]!.reviews[0]!.required = false;
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);

    const multi = singleTask();
    multi.tasks.push({
      id: "orders-ui",
      title: "Implement the order filter UI",
      objective: "Expose the filter.",
      paths: ["src/ui/filter.ts"],
      depends_on: [],
      author_staff_id: "frontend-author",
      reviews: [{ id: "orders-ui-review", staff_id: "ui-reviewer", scope: "UI behavior", required: true }],
    });
    assert.equal(developmentPlanSchema.safeParse(multi).success, false);
    multi.tasks[1]!.reviews[0]!.staff_id = "reviewer";
    multi.integration_reviews.push({
      id: "orders-integration-review",
      staff_id: "backend-author",
      scope: "Integrated behavior",
      required: true,
    });
    assert.equal(developmentPlanSchema.safeParse(multi).success, false);
  });

  it("rejects unsafe or duplicate IDs and review slots", () => {
    const plan = singleTask();
    plan.tasks[0]!.paths = ["/Users/alice/private.ts"];
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
    plan.tasks[0]!.paths = ["src/../../private.ts"];
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
    plan.tasks[0]!.paths = ["src/**/private.ts"];
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
    plan.tasks[0]!.paths = [" src/orders.ts "];
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
    plan.tasks[0]!.paths = ["src/orders.ts"];
    plan.tasks[0]!.reviews.push({ id: "orders-review", staff_id: "another-reviewer", scope: "Second pass", required: true });
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
    plan.tasks[0]!.reviews[1]!.id = "different";
    plan.tasks[0]!.reviews[1]!.staff_id = "backend-author";
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
    plan.tasks[0]!.reviews[1]!.staff_id = "another-reviewer";
    plan.tasks[0]!.reviews[1]!.id = "orders";
    assert.equal(developmentPlanSchema.safeParse(plan).success, false);
  });

  it("distinguishes exact files from directory prefixes and checks renamed paths on both sides", () => {
    assert.equal(pathsOverlap("src/orders.ts", "src/orders.ts"), true);
    assert.equal(pathsOverlap("src/orders.ts", "src/orders.test.ts"), false);
    assert.equal(pathsOverlap("src/orders/", "src/orders/test.ts"), true);
    assert.equal(pathsOverlap("src/orders.ts", "src/"), true);
    assert.equal(pathsOverlap("src/order/", "src/orders.ts"), false);
    assert.doesNotThrow(() => assertReviewedPaths(["src/orders.ts", "src/order-filter/"], ["src/orders.ts", "src/order-filter/index.ts"]));
    assert.throws(() => assertReviewedPaths(["src/orders.ts"], ["src/orders.ts", "src/shared/helper.ts"]), /src\/shared\/helper\.ts/);
    // A rename contributes both its deleted and added path to the changed list.
    assert.throws(() => assertReviewedPaths(["src/orders.ts"], ["src/orders.ts", "src/moved-orders.ts"]), /src\/moved-orders\.ts/);
  });
});
