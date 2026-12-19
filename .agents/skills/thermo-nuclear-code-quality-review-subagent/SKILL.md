---
name: thermo-nuclear-code-quality-review-subagent
description: Perform the independent maintainability review for Rakazo Thermos or a direct request for the pstack code quality audit.
---

# Code quality review

First read [review scope and reviewer instructions](../thermos/references/scope.md). Build or verify the scope before reviewing. Start the report with the exact plain-text `Scope:` line on its own, including the repository path and both revisions.

1. Identify structural regressions. Look for a simpler representation that removes modes, layers, flags or special cases. Show which code could disappear and why behavior would stay the same.
2. Trace ownership across packages. Look for duplicated policy, helpers the project already provides, scattered feature checks, pass-through wrappers and details exposed through shared APIs.
3. Check whether optional fields, casts, silent fallbacks or loosely typed objects hide an invariant. Suggest a concrete boundary or data shape that makes it explicit.
4. Check for partial updates and unnecessary sequencing of independent work. Verify dependencies and failure semantics before proposing atomic updates or parallel work.
5. Compare file sizes at both revisions. If a file crosses 1,000 lines, look for a cohesive split or a strong reason to keep it together. Verify any measurement you cite.

Prioritize structural issues over cosmetic nits. Withhold approval for unjustified complexity, avoidable duplication, boundary leaks or a missed simplification that would materially reduce maintenance cost. Explain the smallest behavior-preserving remedy and the checks that would confirm it.
