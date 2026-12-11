---
"@opengeni/db": patch
---

Readiness reads routines and tables in one fixed order. A routine signature can exist in both the data schema and `opengeni_private`, and the routines query ordered only by name and argument types, so the two rows came back in whichever order the plan produced. The query now also orders by schema and routine id, the `opengeni_subscription_internal` routine query has an order, and the owner-only M3 check looks at a signature in both schemas instead of only the first one it finds. A PostgreSQL test runs the queries under several plans and requires one order.
