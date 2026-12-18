import { checkEvaluation } from "./held-out";
import { suggestedBudget } from "./v1/routing-rule";

// Reproduce the historical result only with the original rule.
checkEvaluation({
  version: 1,
  set: "2f78231f19d1bec578fb9b47500c5da9da642409acde480b4e2cc33b1e44bddf",
  rule: "7e3ed2c21f071ec98cabcf52d1eedad0e07b810a1118fb0936d5e13f306c84d4",
  ruleFile: "v1/routing-rule.ts",
  route: suggestedBudget,
});
