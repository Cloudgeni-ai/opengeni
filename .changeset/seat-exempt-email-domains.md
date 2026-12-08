---
"@opengeni/db": minor
---

The operator of a deployment can name email domains whose people use no plan seat in any organization, so its own support staff can join a customer's organization without taking a seat the customer pays for. The list is empty by default, and then seat counting is unchanged. A person is exempt only while their own sign-in email is verified and at a listed domain; taking a domain off the list makes its people count again, and nobody loses access. Set it with `bun run plans:catalog -- --seat-exempt-domains example.com --revision 0 --operator <name> --reason <reason>`; see "Seat-exempt email domains" in docs/subscription-plans.md.
